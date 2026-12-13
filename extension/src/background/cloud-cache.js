/**
 * Cloud Community Cache Client
 * Handles communication with the Cloudflare Workers API for shared cache
 */

import { STORAGE_KEYS, CLOUD_CACHE_CONFIG, affiliationWasChecked } from '../shared/constants.js';
import browserAPI from '../shared/browser-api.js';
import { debounce } from '../shared/utils.js';
import { UserCacheStorage } from '../shared/user-cache.js';
import { settings } from '../shared/storage.js';
import { CloudLookupBatch } from './cloud-lookup-batch.js';
import { encodeContribution, decodeLookup } from './cloud-records.js';
import { CloudServerStats } from './cloud-server-stats.js';
import { cloudRequest } from './cloud-transport.js';

const CONTRIBUTION_DEDUP_MS = 24 * 60 * 60 * 1000;

function acceptedCount(data, sent) {
    return Number.isInteger(data?.accepted) ? Math.max(0, Math.min(sent, data.accepted)) : sent;
}

class CloudCacheClient {
    constructor() {
        this.enabled = false;
        this.apiUrl = CLOUD_CACHE_CONFIG.API_URL;
        this.batch = new CloudLookupBatch(names => this.fetchLookup(names), () => this.stats.errors++);
        this.activity = new AbortController();
        this.contributionQueue = new Map(); // username -> data
        this.contributeTimeout = null;
        this.requestCount = 0;
        this.requestWindowStart = Date.now();
        this.consecutiveFailures = 0; // Track failures for exponential backoff
        this.backoffUntil = 0; // Timestamp until which we should back off
        this.stats = {
            lookups: 0,
            hits: 0,
            misses: 0,
            contributions: 0,
            errors: 0
        };

        this.recentContributions = new Map();
        this.serverStats = new CloudServerStats();

        this.saveStats = debounce(() => this.forceSaveStats(), 5000);
    }

    async init() {
        // Load enabled state + persisted stats from storage
        const result = await browserAPI.storage.local.get([
            STORAGE_KEYS.CLOUD_CACHE_ENABLED,
            STORAGE_KEYS.CLOUD_STATS,
            STORAGE_KEYS.CLOUD_SERVER_STATS
        ]);

        this.enabled = result[STORAGE_KEYS.CLOUD_CACHE_ENABLED] === true;

        if (result[STORAGE_KEYS.CLOUD_STATS]) {
            this.stats = { ...this.stats, ...result[STORAGE_KEYS.CLOUD_STATS] };
        }

        this.serverStats.restore(result[STORAGE_KEYS.CLOUD_SERVER_STATS]);

        console.log(`☁️ Cloud Cache: ${this.enabled ? 'enabled' : 'disabled'}`);

        // Server stats are loaded from storage above and refreshed lazily by the Options
        // page (stale-while-revalidate), so no eager network fetch on every worker start.
        return this.enabled;
    }

    async setEnabled(enabled) {
        if (typeof enabled !== 'boolean') throw new TypeError('Cloud cache preference must be a boolean');
        await browserAPI.storage.local.set({
            [STORAGE_KEYS.CLOUD_CACHE_ENABLED]: enabled
        });
        this.enabled = enabled;
        if (!enabled) this.cancelPending();
        console.log(`☁️ Cloud Cache: ${enabled ? 'enabled' : 'disabled'}`);

        // Warm the server-stats cache so Options can display instantly.
        if (enabled && this.isConfigured()) {
            this.refreshServerStats({ timeoutMs: 15000 }).catch(() => {});
        }

        return enabled;
    }

    isEnabled() {
        return this.enabled;
    }

    getStats() {
        return { ...this.stats };
    }

    getCachedServerStats() {
        return this.serverStats.snapshot();
    }

    async forceSaveStats() {
        try {
            await browserAPI.storage.local.set({
                [STORAGE_KEYS.CLOUD_STATS]: this.stats
            });
        } catch (error) {
            console.warn('☁️ Failed to save cloud stats:', error.message);
        }
    }

    checkRateLimit() {
        const now = Date.now();

        // Reset window if minute has passed
        if (now - this.requestWindowStart > 60000) {
            this.requestCount = 0;
            this.requestWindowStart = now;
        }

        if (this.requestCount >= CLOUD_CACHE_CONFIG.MAX_REQUESTS_PER_MINUTE) {
            return false;
        }

        this.requestCount++;
        return true;
    }

    lookup(usernames) {
        return this.enabled ? this.batch.lookup(usernames) : Promise.resolve(new Map());
    }

    cancelPending() {
        this.activity.abort();
        this.activity = new AbortController();
        this.batch.cancel();
        clearTimeout(this.contributeTimeout);
        this.contributeTimeout = null;
        this.contributionQueue.clear();
    }

    shouldBackoff() {
        return Date.now() < this.backoffUntil;
    }

    recordSuccess() {
        this.consecutiveFailures = 0;
        this.backoffUntil = 0;
    }

    recordFailure() {
        this.consecutiveFailures++;
        const delay = Math.min(1000 * 2 ** this.consecutiveFailures, 30000);
        this.backoffUntil = Date.now() + delay;
        return delay;
    }

    async fetchLookup(usernames) {
        const { signal: activity } = this.activity;
        if (!this.enabled) return new Map();
        // Check backoff first
        if (this.shouldBackoff()) {
            console.warn('☁️ Cloud cache in backoff period, skipping lookup');
            return new Map();
        }

        const results = new Map();
        let hasSuccess = false;
        let hasFailure = false;
        for (let i = 0; i < usernames.length; i += CLOUD_CACHE_CONFIG.BATCH_SIZE) {
            if (!this.checkRateLimit()) break;
            this.stats.lookups++;
            const batch = usernames.slice(i, i + CLOUD_CACHE_CONFIG.BATCH_SIZE);
            try {
                const url = this.apiUrl + '/lookup?users=' + batch.join(',');
                const data = await cloudRequest(url, CLOUD_CACHE_CONFIG.LOOKUP_TIMEOUT_MS, activity);
                if (activity.aborted) return new Map();
                const now = Date.now();
                const { hits, misses, unexpected } = decodeLookup(batch, data, now);
                if (unexpected && settings.get('debugMode') === true) {
                    console.warn('[xposed#23] Unrequested cloud records ignored', unexpected);
                }
                this.stats.hits += hits.size;
                this.stats.misses += misses;
                for (const [name, entry] of hits) {
                    results.set(name, entry);
                    // Leave lean entries eligible for an upgrade from the next full observation.
                    if (affiliationWasChecked(entry.meta)) this.rememberContribution(name, now);
                }
                hasSuccess = true;
            } catch (error) {
                if (activity.aborted) return new Map();
                hasFailure = true;
                if (error.name === 'AbortError' || error.code === 'TIMEOUT') {
                    console.warn('☁️ Cloud lookup timed out');
                } else {
                    console.error('☁️ Cloud lookup failed:', error.message);
                }
                this.stats.errors++;
            }
        }

        // Update backoff state based on results
        if (hasSuccess && !hasFailure) {
            this.recordSuccess();
        } else if (hasFailure) {
            this.recordFailure();
        }

        // Save stats (debounced)
        this.saveStats();

        return results;
    }

    // Keep insertion order chronological, including repeat hits. Once the first
    // unexpired entry is reached, all remaining entries are fresh too.
    rememberContribution(name, now) {
        const history = this.recentContributions;
        history.delete(name);
        history.set(name, now);
        for (const [key, time] of history) {
            if (now - time < CONTRIBUTION_DEDUP_MS) break;
            history.delete(key);
        }
    }

    async contribute(username, data) {
        if (!this.enabled || !username || !data) return;
        const normalizedUsername = username.toLowerCase();
        const last = this.recentContributions.get(normalizedUsername);
        if (last && Date.now() - last < CONTRIBUTION_DEDUP_MS) return;
        const entry = encodeContribution(data, true);
        if (!entry) return;
        this.contributionQueue.set(normalizedUsername, { entry, timestamp: data.timestamp });

        if (this.contributionQueue.size >= CLOUD_CACHE_CONFIG.CONTRIBUTE_BATCH_SIZE) {
            this.flushContributions();
        } else {
            this.scheduleContributionFlush(CLOUD_CACHE_CONFIG.CONTRIBUTE_DELAY_MS);
        }
    }

    scheduleContributionFlush(delay) {
        clearTimeout(this.contributeTimeout);
        this.contributeTimeout = setTimeout(() => this.flushContributions(), delay);
    }

    /** Use one wire format and include response decoding in the timeout for both upload paths. */
    postContributions(entries, timeoutMs) {
        return cloudRequest(this.apiUrl + '/contribute', timeoutMs, this.activity.signal, entries);
    }

    async flushContributions() {
        if (!this.enabled || !this.contributionQueue.size) return;
        const { signal: activity } = this.activity;

        if (this.contributeTimeout) {
            clearTimeout(this.contributeTimeout);
            this.contributeTimeout = null;
        }

        // Check backoff before attempting
        if (this.shouldBackoff()) {
            console.warn('☁️ Cloud cache in backoff period, deferring contributions');
            this.scheduleContributionFlush(this.backoffUntil - Date.now() + 1000);
            return;
        }

        // IMPORTANT: Check rate limit BEFORE clearing the queue
        if (!this.checkRateLimit()) {
            console.warn('☁️ Contribution rate limited (client-side), will retry');
            this.scheduleContributionFlush(60000);
            return;
        }

        // A retry can outlive its observations or grow beyond the wire batch limit.
        const queued = new Map();
        const entries = Object.create(null);
        for (const [key, record] of this.contributionQueue) {
            this.contributionQueue.delete(key);
            if (!UserCacheStorage.isFreshObservation(record)) continue;
            entries[key] = record.entry;
            queued.set(key, record);
            if (queued.size === CLOUD_CACHE_CONFIG.CONTRIBUTE_BATCH_SIZE) break;
        }
        if (this.contributionQueue.size) this.scheduleContributionFlush(CLOUD_CACHE_CONFIG.CONTRIBUTE_DELAY_MS);
        if (!queued.size) return;

        try {
            const data = await this.postContributions(entries, CLOUD_CACHE_CONFIG.CONTRIBUTE_TIMEOUT_MS);
            if (activity.aborted) return;
            const accepted = acceptedCount(data, queued.size);
            this.stats.contributions += accepted;
            this.recordSuccess();
            if (accepted === queued.size) {
                const now = Date.now();
                for (const username of queued.keys()) this.rememberContribution(username, now);
            }
        } catch (error) {
            if (activity.aborted) return;
            if (error.name === 'AbortError' || error.code === 'TIMEOUT') {
                console.warn('☁️ Contribution timed out, will retry');
            } else {
                console.error('☁️ Contribution failed:', error.message);
            }
            this.stats.errors++;
            // Newer observations queued during the upload take priority.
            for (const [name, record] of queued) {
                if (!this.contributionQueue.has(name)) this.contributionQueue.set(name, record);
            }
            this.scheduleContributionFlush(this.recordFailure());
        }

        this.saveStats();
    }

    isConfigured() {
        return this.apiUrl && !this.apiUrl.includes('YOUR_SUBDOMAIN');
    }

    /**
     * Bulk sync local cache entries to cloud
     * @param {Object} cacheEntries - Map of username -> data
     * @returns {Object} - { synced, skipped, errors }
     */
    async bulkSync(cacheEntries) {
        if (!this.enabled || !this.isConfigured()) {
            return { synced: 0, skipped: 0, errors: 0, message: 'Cloud cache not enabled' };
        }

        const { signal: activity } = this.activity;
        const entries = Object.entries(cacheEntries);
        if (entries.length === 0) {
            return { synced: 0, skipped: 0, errors: 0, message: 'No entries to sync' };
        }

        let synced = 0;
        let skipped = 0;
        let errors = 0;

        const batchSize = 25;
        console.log(`☁️ Bulk sync: ${entries.length} entries in ${Math.ceil(entries.length / batchSize)} batches`);

        for (let i = 0; i < entries.length; i += batchSize) {
            if (activity.aborted) {
                skipped += entries.length - i;
                break;
            }
            const batch = entries.slice(i, i + batchSize);
            const batchEntries = Object.create(null);

            for (const [username, data] of batch) {
                const entry = encodeContribution(data);
                const key = username.toLowerCase();
                if (!entry || Object.hasOwn(batchEntries, key)) skipped++;
                else batchEntries[key] = entry;
            }

            const count = Object.keys(batchEntries).length;
            if (!count) continue;

            try {
                const data = await this.postContributions(batchEntries, 10000);
                const accepted = activity.aborted ? 0 : acceptedCount(data, count);
                synced += accepted;
                skipped += count - accepted;
            } catch (error) {
                if (activity.aborted) {
                    skipped += count;
                    continue;
                }
                console.error('☁️ Bulk sync batch error:', error.message);
                errors += count;
            }

            // Longer delay between batches to avoid rate limiting
            if (i + batchSize < entries.length && !activity.aborted) await new Promise(resolve => setTimeout(resolve, 500));
        }

        // Don't save stats here since we didn't modify contribution count

        console.log(`☁️ Bulk sync complete: ${synced} synced, ${skipped} skipped, ${errors} errors`);

        return {
            synced,
            skipped,
            errors,
            message: `Synced ${synced} entries to cloud`
        };
    }

    /**
     * Fetch server statistics (total entries in cloud cache)
     *
     * Stale-while-revalidate behavior:
     * - returns cached stats immediately if available (even if stale) when allowStale is true
     * - refreshes from network when force is true or cache is stale
     */
    async fetchServerStats({ timeoutMs = 8000, maxAgeMs = 5 * 60 * 1000, allowStale = true, force = false } = {}) {
        if (!this.isConfigured()) return null;
        const cached = this.getCachedServerStats();
        if (!this.enabled || (!force && cached && Date.now() - this.serverStats.fetchedAt < maxAgeMs)) return cached;
        const refresh = this.refreshServerStats({ timeoutMs });
        return allowStale && cached && !force ? cached : refresh;
    }

    refreshServerStats({ timeoutMs = 8000 } = {}) {
        if (!this.enabled || !this.isConfigured()) return Promise.resolve(this.getCachedServerStats());
        return this.serverStats.refresh(this.apiUrl, timeoutMs, this.activity.signal);
    }
}

// Singleton instance
const cloudCache = new CloudCacheClient();
export default cloudCache;
