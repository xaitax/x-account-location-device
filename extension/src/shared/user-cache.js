import { hasAccountData } from './account-response.js';
import { hasRichMetadata, metadataObservedAt, hasConflictingSharedMetadata, sameAccountSignals } from './account-metadata.js';
import { CACHE_CONFIG, affiliationWasChecked } from './constants.js';
import { joinTime } from './account-counts.js';
import { LRUCache } from './lru-cache.js';
import { AccountPersistence } from './account-persistence.js';

/**
 * User cache data storage with per-entry expiry tracking
 */
export class UserCacheStorage {
    constructor(persistence = new AccountPersistence(), maxEntries = CACHE_CONFIG.MAX_ENTRIES) {
        this.persistence = persistence;
        this.cache = new LRUCache(maxEntries);
        this.pending = new Set();
        this.reset = false;
        this.dirty = false;
        this.loaded = false;
        this.saveTimeoutId = null;
        this.writing = Promise.resolve();
        this.nextExpiry = Infinity;
    }

    /** X handles are case-insensitive, including legacy persisted cache keys. */
    static key(screenName) {
        return typeof screenName === 'string' ? screenName.trim().toLowerCase() : '';
    }

    static hasCompleteMetadata(data, now = Date.now()) {
        if (!hasRichMetadata(data)) return false;
        const observedAt = metadataObservedAt(data, now);
        if (observedAt === null) return false;
        const deadline = Object.hasOwn(data, 'metaExpiresAt') ? data.metaExpiresAt : observedAt + CACHE_CONFIG.EXPIRY_MS;
        return Number.isFinite(deadline) && Math.min(deadline, observedAt + CACHE_CONFIG.EXPIRY_MS) > now;
    }

    /** Attach RAM-only metadata provenance, clamped to its original source deadline. */
    static withMetadataDeadline(entry, now = Date.now()) {
        const { value, expiry } = entry;
        if (!hasRichMetadata(value)) {
            if (!Object.hasOwn(value, 'metaTimestamp') && !Object.hasOwn(value, 'metaExpiresAt')) return entry;
            const copy = { ...value };
            delete copy.metaTimestamp;
            delete copy.metaExpiresAt;
            return { ...entry, value: copy };
        }
        const metaTimestamp = metadataObservedAt(value, now);
        const sourceDeadline = metaTimestamp === null ? null : metaTimestamp + CACHE_CONFIG.EXPIRY_MS;
        const existingDeadline = Object.hasOwn(value, 'metaExpiresAt') ? value.metaExpiresAt : sourceDeadline;
        const metaExpiresAt = Number.isFinite(existingDeadline) && sourceDeadline !== null
            ? Math.min(expiry, existingDeadline, sourceDeadline) : null;
        if (value.metaTimestamp === metaTimestamp && value.metaExpiresAt === metaExpiresAt) return entry;
        return { ...entry, value: { ...value, metaTimestamp, metaExpiresAt } };
    }

    /** Pick the authoritative observation without renewing either source's deadline. */
    static selectEntry(previous, candidate, now = Date.now()) {
        candidate = UserCacheStorage.withMetadataDeadline(candidate, now);
        if (!previous || previous.expiry <= now) return candidate;
        previous = UserCacheStorage.withMetadataDeadline(previous, now);
        const previousTime = UserCacheStorage.observationTimestamp(previous.value, now);
        const candidateTime = UserCacheStorage.observationTimestamp(candidate.value, now);
        const previousFull = UserCacheStorage.hasCompleteMetadata(previous.value, now);
        const candidateFull = UserCacheStorage.hasCompleteMetadata(candidate.value, now);
        const candidateOlder = previousTime !== null && (candidateTime === null || candidateTime < previousTime);
        const sameTime = previousTime === candidateTime;
        // At the same source time, a complete live observation beats a cloud subset.
        if (candidateOlder || (sameTime && previousFull && !candidateFull) ||
            (sameTime && previous.value.fromCloud === false && candidate.value.fromCloud === true)) {
            return previous;
        }

        // Keep full in-memory details across a newer compatible subset, but never
        // carry them over changed location/device/accuracy or a recycled handle.
        const previousId = previous.value.meta?.restId;
        const candidateId = candidate.value.meta?.restId;
        const sameAccount = typeof previousId === 'string' && /^[0-9]{1,20}$/.test(previousId) &&
            typeof candidateId === 'string' && candidateId === previousId;
        if (previousFull && !candidateFull && sameAccount && sameAccountSignals(previous.value, candidate.value) &&
            !hasConflictingSharedMetadata(previous.value.meta, candidate.value.meta)) {
            return {
                ...candidate,
                value: { ...candidate.value,
                    // These transient fields are intentionally excluded by toPersistedValue.
                    metaTimestamp: previous.value.metaTimestamp,
                    metaExpiresAt: previous.value.metaExpiresAt,
                    // Null/absent cloud defaults must not erase known full fields
                    // or affiliation artwork. This remains the old full projection.
                    meta: previous.value.meta }
            };
        }
        return candidate;
    }

    load() {
        return this.loading ??= this.loadEntries();
    }

    async loadEntries() {
        try {
            // A worker may wake while the previous database connection is closing.
            const rows = await this.persistence.read().catch(() => this.persistence.read());
            const now = Date.now();
            for (const row of rows) {
                const key = UserCacheStorage.key(row.key);
                const entry = UserCacheStorage.restore(row, now);
                if (!key || !entry) {
                    if (this.persistence.incremental) this.markChanged(row.key);
                    continue;
                }
                this.store(key, UserCacheStorage.selectEntry(this.cache.peek(key), entry, now));
            }
            if (this.persistence.needsMigration) {
                await this.persistence.migrate(this.rows(this.cache.keys()));
            }
        } catch (error) {
            // Keep the extension usable, but don't overwrite an unreadable cache.
            this.readFailed = true;
            this.pending.clear();
            this.dirty = false;
            console.error('Failed to load user cache:', error);
        }
        this.loaded = true;
    }

    static restore({ value, expiry }, now) {
        if (!value || typeof value !== 'object' || !Number.isFinite(expiry) || expiry <= now) return null;
        const timestamp = UserCacheStorage.observationTimestamp(value, now);
        // An unknown legacy age keeps its old deadline. Migration never renews it.
        if (timestamp !== null) expiry = Math.min(expiry, timestamp + CACHE_CONFIG.EXPIRY_MS);
        if (expiry <= now) return null;
        const restored = UserCacheStorage.fromPersistedValue(value);
        return hasAccountData(restored) ? { value: { ...restored, timestamp }, expiry } : null;
    }

    /** Persist only filter signals and their provenance. Rich hovercard data stays in RAM. */
    static toPersistedValue(value) {
        if (!value || typeof value !== 'object') return value;

        const slim = {
            location: value.location ?? null,
            device: value.device ?? null,
            locationAccurate: value.locationAccurate !== false,
            timestamp: UserCacheStorage.observationTimestamp(value)
        };
        if (typeof value.fromCloud === 'boolean') slim.fromCloud = value.fromCloud;

        // Affiliation is flattened to a single short key rather than a nested meta object,
        // which is worth ~55 bytes on every one of up to 50k entries:
        //   absent  → nobody has checked this account (filter treats it as unknown)
        //   ''      → checked, has no affiliation
        //   'Name'  → affiliated
        if (affiliationWasChecked(value.meta)) {
            slim.af = value.meta.affiliate?.name || '';
        }

        // X's new design leaves the join date out of its timelines, so the account-age
        // filter depends on this copy after a restart (#90). Whole seconds: ~15 bytes.
        const joined = joinTime(value.meta?.createdAt);
        if (joined !== undefined) slim.c = Math.floor(joined / 1000);

        return slim;
    }

    /**
     * Inverse of toPersistedValue: rebuild the in-memory shape from a stored entry.
     * Entries written before this format simply pass through — they still carry their
     * original `meta`, so nothing needs migrating.
     * @param {any} value
     * @returns {any}
     */
    static fromPersistedValue(value) {
        if (!value || typeof value !== 'object' || (value.af === undefined && value.c === undefined)) return value;

        const { af, c, ...rest } = value;
        const joined = Number.isSafeInteger(c) ? joinTime(c * 1000) : undefined;
        if (af === undefined && joined === undefined) return rest;
        // Only the shared subset was persisted, so the hovercard must refetch
        // rather than render a card missing the name, avatar and verification.
        const meta = { partial: true };
        if (af !== undefined) {
            // Present-but-null is what marks this account as "affiliation checked".
            meta.affiliateUsername = null;
            meta.affiliate = af ? { name: af } : null;
        }
        if (joined !== undefined) meta.createdAt = new Date(joined).toISOString();
        return { ...rest, meta };
    }

    store(key, entry) {
        const evicted = this.cache.set(key, entry);
        if (evicted !== undefined) this.markChanged(evicted);
        this.nextExpiry = Math.min(this.nextExpiry, entry.expiry);
    }

    // Reads change LRU order but never start a write. The next batch records
    // that order along with any edits. An untouched entry costs no serialization.
    touch(key) {
        if (this.readFailed || !this.persistence.incremental) return;
        this.pending.delete(key);
        this.pending.add(key);
    }

    markChanged(key) {
        if (this.readFailed) return;
        this.touch(key);
        this.dirty = true;
        this.scheduleSave();
    }

    rows(keys) {
        const rows = [];
        for (const key of keys) {
            const entry = this.cache.peek(key);
            rows.push(entry
                ? { key, value: UserCacheStorage.toPersistedValue(entry.value), expiry: entry.expiry }
                : { key });
        }
        return rows;
    }

    /** Explicit saves, timer flushes, imports and clears share one ordered queue. */
    save(force = false) {
        this.writing = this.writing.then(() => this.flush(force));
        return this.writing;
    }

    async flush(force) {
        if (this.saveTimeoutId !== null) clearTimeout(this.saveTimeoutId);
        this.saveTimeoutId = null;
        if (this.readFailed) return false;
        this.pruneExpired();
        if (!this.dirty && !(force && this.pending.size)) return true;

        const pending = this.pending;
        const reset = this.reset;
        this.pending = new Set();
        this.dirty = this.reset = false;
        try {
            const rows = this.rows(this.persistence.incremental ? pending : this.cache.keys());
            await this.writeBatch(rows, reset);
            return true;
        } catch (error) {
            // Newer mutations win. A clear supersedes every older pending write.
            if (!this.reset) {
                for (const key of this.pending) pending.delete(key);
                this.pending = new Set([...pending, ...this.pending]);
                this.reset = reset;
            }
            this.dirty = true;
            this.scheduleSave(CACHE_CONFIG.SNAPSHOT_INTERVAL_MS);
            console.error('Failed to save user cache:', error);
            return false;
        }
    }

    async writeBatch(rows, reset) {
        try {
            return await this.persistence.write(rows, reset);
        } catch (error) {
            const incremental = this.persistence.incremental;
            if (!/quota/i.test(error?.name + ' ' + error?.message) || this.reset ||
                (!incremental && this.dirty) || this.cache.size < 2) throw error;

            // Stage a smaller transaction. Evict only after commit, and only
            // records that haven't been touched or replaced during either write.
            const victims = new Map();
            const count = Math.ceil(this.cache.size / 4);
            for (const key of this.cache.keys()) {
                if (this.pending.has(key)) continue;
                victims.set(key, this.cache.peek(key));
                if (victims.size === count) break;
            }
            if (!victims.size) throw error;
            const retry = rows.filter(row => !victims.has(row.key));
            if (incremental && !reset) {
                for (const key of victims.keys()) retry.push({ key });
            }
            await this.persistence.write(retry, reset);
            if (this.reset) return;
            for (const [key, entry] of victims) {
                if (this.cache.peek(key) !== entry) continue;
                if (this.pending.has(key)) this.markChanged(key);
                else this.cache.delete(key);
            }
        }
    }

    scheduleSave(delay = this.persistence.incremental ? CACHE_CONFIG.SAVE_INTERVAL_MS : CACHE_CONFIG.SNAPSHOT_INTERVAL_MS) {
        if (this.saveTimeoutId !== null || this.readFailed) return;
        this.saveTimeoutId = setTimeout(() => {
            this.saveTimeoutId = null;
            void this.save();
        }, delay);
    }

    get(screenName) {
        const key = UserCacheStorage.key(screenName);
        const entry = key ? this.cache.get(key) : null;
        if (!entry) return undefined;
        if (entry.expiry <= Date.now()) {
            this.delete(key);
            return undefined;
        }
        this.touch(key);
        return entry.value;
    }

    /** Source observation time in milliseconds; null means unknown or invalid. */
    static observationTimestamp(data, now = Date.now()) {
        const timestamp = data?.timestamp;
        return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now
            ? timestamp
            : null;
    }

    static isFreshObservation(data, now = Date.now()) {
        const timestamp = UserCacheStorage.observationTimestamp(data, now);
        return timestamp !== null && timestamp + CACHE_CONFIG.EXPIRY_MS > now;
    }

    /**
     * Store live data or a dated cached observation without renewing its source age.
     * Undated live callers remain supported. Cached/imported data must carry a
     * timestamp (null when unknown); an unknown legacy entry keeps its old expiry.
     * @returns {boolean} whether the value was accepted
     */
    set(screenName, data) {
        const key = UserCacheStorage.key(screenName);
        if (!key || !hasAccountData(data)) return false;
        const now = Date.now();
        const isUndatedLive = !Object.hasOwn(data, 'timestamp') && data.fromCloud !== true;
        const timestamp = isUndatedLive ? now : UserCacheStorage.observationTimestamp(data, now);
        const previous = this.cache.get(key);
        if (previous) this.touch(key);
        // Re-selecting the same accepted snapshot is not a new observation or
        // persistence mutation. Undated live inputs still need their initial stamp.
        if (Object.hasOwn(data, 'timestamp') && previous?.value === data && previous.expiry > now) return true;
        let expiry;
        if (timestamp === null) {
            // Re-selecting the same legacy local record after a cloud lookup must not
            // renew it. A newly received cloud/import record of unknown age is a miss.
            if (!previous || previous.value !== data || previous.expiry <= now) return false;
            expiry = previous.expiry;
        } else {
            expiry = timestamp + CACHE_CONFIG.EXPIRY_MS;
            if (previous?.value === data) expiry = Math.min(expiry, previous.expiry);
            if (expiry <= now) return false;
        }
        const entry = UserCacheStorage.selectEntry(previous, { value: { ...data, timestamp }, expiry }, now);
        if (entry === previous) return false;
        this.store(key, entry);
        this.markChanged(key);
        return true;
    }

    /** Normalized keys give restores a direct lookup, even for mixed-case legacy backups. */
    restoreIfNewer(entry) {
        const key = UserCacheStorage.key(entry.screenName);
        const saved = this.cache.peek(key);
        if (saved?.expiry > Date.now() && saved.value.timestamp >= entry.timestamp) return false;
        return this.set(key, saved ? { ...entry, screenName: key } : entry);
    }

    has(screenName) {
        return this.get(screenName) !== undefined;
    }

    delete(screenName) {
        const key = UserCacheStorage.key(screenName);
        if (!this.cache.delete(key)) return false;
        this.markChanged(key);
        return true;
    }

    clear() {
        this.cache.clear();
        this.nextExpiry = Infinity;
        this.pending.clear();
        if (this.readFailed) {
            this.writing = this.writing.then(() => this.recoverClear());
            return this.writing;
        }
        this.dirty = this.reset = true;
        return this.save();
    }

    async recoverClear() {
        try {
            if (!await this.persistence.clearUnreadable()) return false;
            this.readFailed = false;
            // Edits arriving while the transaction ran belong after the clear.
            for (const key of this.cache.keys()) this.markChanged(key);
            return true;
        } catch (error) {
            console.error('Could not clear the unreadable account cache:', error);
            return false;
        }
    }

    get size() {
        this.pruneExpired();
        return this.cache.size;
    }

    pruneExpired() {
        const now = Date.now();
        if (now < this.nextExpiry) return;
        this.nextExpiry = Infinity;
        for (const [key, entry] of this.cache.entries()) {
            if (entry.expiry <= now) this.delete(key);
            else this.nextExpiry = Math.min(this.nextExpiry, entry.expiry);
        }
    }

    /** Read-only iteration for aggregates. Never promote an entry in the LRU. */
    *values() {
        const now = Date.now();
        for (const [key, entry] of this.cache.entries()) {
            if (entry.expiry <= now) this.delete(key);
            else yield entry.value;
        }
    }

    /** @param {(screenName: string, value: object) => void} callback */
    forEach(callback) {
        this.pruneExpired();
        for (const [key, entry] of this.cache.entries()) {
            callback(key, entry.value);
        }
    }

    getAll() {
        const entries = [];
        this.forEach((screenName, value) => entries.push({ screenName, ...value }));
        return entries;
    }
}
