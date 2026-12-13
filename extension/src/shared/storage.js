/**
 * Storage Abstraction Layer
 * Uses chrome.storage/browser.storage API with LRU cache support
 */

import browserAPI from './browser-api.js';
import { STORAGE_KEYS, DEFAULT_SETTINGS, canonicalCountry, normalizeAccountId } from './constants.js';
import { UserCacheStorage } from './user-cache.js';
import { LRUCache } from './lru-cache.js';
import { normalizeLinkRule } from './domain-utils.js';
import { FILTER_SOURCES } from './filter-registry.js';
import { ACCOUNT_COUNT_FILTERS, isAccountCountThreshold } from './account-counts.js';
import { BADGE_SIZES, normalizeBadgeSize } from './badge-appearance.js';
import { normalizeRegionCountrySelections, areRegionCountrySelectionsEqual } from './region-membership.js';

// One ordering counter per configuration store. Persisted alongside its state in
// the same local-storage write, so delayed replies remain orderable after a
// service-worker restart. This metadata is never included in exported settings.
function nextStateRevision(revision) {
    if (revision >= Number.MAX_SAFE_INTEGER) throw new RangeError('Configuration revision limit reached');
    return revision + 1;
}

/**
 * Generic Set-backed blocked-value storage.
 *
 * Consolidates the previously near-identical BlockedCountries/Regions/Tags
 * classes. Parameterized by:
 *   - storageKey: the chrome.storage key to persist under
 *   - label:      human-readable label for log lines
 *   - normalize:  function applied to incoming values before storing/looking up
 *                 (countries/regions: trim + lowercase; tags: trim, case-kept)
 *   - defaults:   optional array seeded on first run only (when the key has never
 *                 been written). After that the user's edits — including clearing
 *                 the list — always win, because the key then exists as an array.
 *
 * normalize returns a falsy value to reject the input (e.g. empty after trim).
 */
class BlockedSetStorage {
    constructor({ storageKey, label, normalize, defaults = [] }) {
        this.values = new Set();
        this.loaded = false;
        this.storageKey = storageKey;
        this.revisionKey = `${storageKey}_revision`;
        this.revision = 0;
        this.label = label;
        this.normalize = normalize;
        this.defaults = Array.isArray(defaults) ? defaults : [];
        this.mutationQueue = Promise.resolve();
        this.loadPromise = null;
    }

    async load() {
        if (this.loadPromise) return this.loadPromise;
        if (this.loaded) return;
        this.loadPromise = this.loadState();
        try {
            await this.loadPromise;
        } finally {
            this.loadPromise = null;
        }
    }

    async loadState() {
        try {
            const result = await browserAPI.storage.local.get([this.storageKey, this.revisionKey]);
            const stored = result[this.storageKey];
            const revision = result[this.revisionKey];
            this.revision = Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
            // The read succeeded, so a first-run seed can enter the mutation queue.
            this.loaded = true;

            if (Array.isArray(stored)) {
                // Aliases and normalizers can change between releases. Old saved
                // values must obey the same rules as newly added values.
                this.values = new Set(stored.map(value => this.normalize(value)).filter(Boolean));
                console.log(`🚫 Loaded ${this.values.size} ${this.label}`);
            } else if (this.defaults.length) {
                // First run only: the key has never been written. Seed the defaults
                // and persist once so the value is real and consistent everywhere —
                // after this the user's edits (including clearing) stick.
                await this.setAll(this.defaults);
                console.log(`🌱 Seeded ${this.values.size} default ${this.label}`);
            }

            this.loaded = true;
        } catch (error) {
            console.error(`Failed to load ${this.label}:`, error);
            this.loaded = false;
            throw error;
        }
    }

    async save(values = this.values, revision = this.revision) {
        try {
            const array = Array.from(values);
            await browserAPI.storage.local.set({
                [this.storageKey]: array,
                [this.revisionKey]: revision
            });
            console.log(`💾 Saved ${array.length} ${this.label}`);
        } catch (error) {
            console.error(`Failed to save ${this.label}:`, error);
            throw error;
        }
    }

    /** Commit one mutation at a time; failed writes never change the visible Set. */
    commitMutation(change) {
        const operation = this.mutationQueue.then(async () => {
            if (!this.loaded) throw new Error(`${this.label} must be loaded before editing`);
            const next = new Set(this.values);
            if (change(next) === false) return;
            const revision = nextStateRevision(this.revision);
            await this.save(next, revision);
            this.values = next;
            this.revision = revision;
        });
        // Keep later operations usable after a failure, while returning the real
        // rejection to the caller so the message handler reports success:false.
        this.mutationQueue = operation.catch(() => {});
        return operation;
    }

    /**
     * Replace the entire in-memory set from an array/iterable and persist once.
     * Mutates the Set a single time and performs exactly one write.
     * @param {Iterable<string>} valuesIterable
     * @returns {Promise<void>}
     */
    setAll(valuesIterable) {
        const next = new Set();
        if (valuesIterable) {
            for (const value of valuesIterable) {
                const normalized = this.normalize(value);
                if (normalized) {
                    next.add(normalized);
                }
            }
        }
        return this.commitMutation(values => {
            values.clear();
            for (const value of next) values.add(value);
        });
    }

    isBlocked(value) {
        if (!value) return false;
        const normalized = this.normalize(value);
        if (!normalized) return false;
        return this.values.has(normalized);
    }

    add(value) {
        const normalized = this.normalize(value);
        if (!normalized) return Promise.resolve();
        return this.commitMutation(values => {
            if (values.has(normalized)) return false;
            values.add(normalized);
        });
    }

    remove(value) {
        const normalized = this.normalize(value);
        if (!normalized) return Promise.resolve();
        return this.commitMutation(values => values.delete(normalized));
    }

    toggle(value) {
        const normalized = this.normalize(value);
        if (!normalized) return Promise.resolve();
        return this.commitMutation(values => {
            if (values.has(normalized)) values.delete(normalized);
            else values.add(normalized);
        });
    }

    /**
     * Check if any of the given values are blocked.
     * @param {string[]} valuesToCheck - Array of values to check
     * @returns {string|null} - The first blocked value found, or null
     */
    findBlocked(valuesToCheck) {
        if (!valuesToCheck || !Array.isArray(valuesToCheck)) return null;
        for (const value of valuesToCheck) {
            if (this.isBlocked(value)) {
                return this.normalize(value);
            }
        }
        return null;
    }

    clear() {
        return this.commitMutation(values => { values.clear(); });
    }

    get size() {
        return this.values.size;
    }

    getAll() {
        return Array.from(this.values);
    }

    /** Capture data and ordering metadata without an asynchronous gap. */
    snapshot() {
        return { data: this.getAll(), revision: this.revision };
    }

    has(value) {
        return this.isBlocked(value);
    }
}

// Normalizers: countries/regions are trimmed + lowercased; tags keep their case.
const normalizeLower = value => {
    if (!value || typeof value !== 'string') return '';
    return value.trim().toLowerCase();
};
// Countries additionally fold aliases onto the canonical name, so a config imported
// with "Macedonia" or "USA" still matches what X reports.
const normalizeCountry = value => canonicalCountry(value);
const normalizeTag = value => {
    if (!value || typeof value !== 'string') return '';
    return value.trim();
};
// Languages are stored as the lowercase primary BCP-47 subtag ("zh" from "zh-Hant"),
// matching how observer.js reads X's per-tweet lang attribute.
const normalizeLanguage = value => {
    if (!value || typeof value !== 'string') return '';
    return value.trim().toLowerCase().split('-')[0];
};
// Allowlisted accounts use the lowercase screen name (X handles are
// case-insensitive). Accepts an optional leading "@" and enforces X's handle rule
// (1-15 chars, alphanumeric + underscore); anything else is rejected.
const normalizeUsername = value => {
    if (!value || typeof value !== 'string') return '';
    const handle = value.trim().replace(/^@+/, '').toLowerCase();
    return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : '';
};

/**
 * Settings storage
 */
class SettingsStorage {
    constructor() {
        this.settings = { ...DEFAULT_SETTINGS };
        this.loaded = false;
        this.listeners = new Set();
        this.mutationQueue = Promise.resolve();
        this.revisionKey = `${STORAGE_KEYS.SETTINGS}_revision`;
        this.revision = 0;
        this.loadPromise = null;
    }

    async load() {
        if (this.loadPromise) return this.loadPromise;
        if (this.loaded) return;
        this.loadPromise = this.loadState();
        try {
            await this.loadPromise;
        } finally {
            this.loadPromise = null;
        }
    }

    async loadState() {
        try {
            const result = await browserAPI.storage.local.get([STORAGE_KEYS.SETTINGS, this.revisionKey]);
            const stored = result[STORAGE_KEYS.SETTINGS];
            const revision = result[this.revisionKey];
            this.revision = Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
            
            if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
                this.settings = { ...DEFAULT_SETTINGS, ...stored };
            }
            this.settings.badgeSize = normalizeBadgeSize(this.settings.badgeSize);
            this.settings.regionCountrySelections = normalizeRegionCountrySelections(this.settings.regionCountrySelections);
            if (typeof this.settings.showBadgeBackground !== 'boolean') {
                this.settings.showBadgeBackground = DEFAULT_SETTINGS.showBadgeBackground;
            }
            this.settings.highlightInLists = this.settings.highlightInLists === true;
            for (const { key, max } of ACCOUNT_COUNT_FILTERS) {
                if (!isAccountCountThreshold(this.settings[key], max)) this.settings[key] = DEFAULT_SETTINGS[key];
            }
            
            this.loaded = true;
            console.log('⚙️ Settings loaded:', this.settings);
        } catch (error) {
            console.error('Failed to load settings:', error);
            this.loaded = false;
            throw error;
        }
    }

    async save(values = this.settings, revision = this.revision, additionalEntries = {}) {
        try {
            if (!BADGE_SIZES.includes(values.badgeSize)) throw new TypeError('Invalid badge size.');
            if (typeof values.showBadgeBackground !== 'boolean') throw new TypeError('Invalid badge background preference.');
            if (typeof values.highlightInLists !== 'boolean') throw new TypeError('Invalid List highlighting preference.');
            normalizeRegionCountrySelections(values.regionCountrySelections, { strict: true });
            for (const { key, max } of ACCOUNT_COUNT_FILTERS) {
                if (!isAccountCountThreshold(values[key], max)) throw new TypeError(`Invalid account-count threshold: ${key}.`);
            }
            await browserAPI.storage.local.set({
                ...additionalEntries,
                [STORAGE_KEYS.SETTINGS]: values,
                [this.revisionKey]: revision
            });
        } catch (error) {
            console.error('Failed to save settings:', error);
            throw error;
        }
    }

    /** Serialize partial updates and expose them only after persistence succeeds. */
    commitMutation(change) {
        const operation = this.mutationQueue.then(async () => {
            if (!this.loaded) throw new Error('Settings must be loaded before editing');
            const next = change({ ...this.settings });
            if (!next) return this.get();
            const revision = nextStateRevision(this.revision);
            await this.save(next, revision);
            this.settings = next;
            this.revision = revision;
            this.notifyListeners();
            return this.get();
        });
        this.mutationQueue = operation.catch(() => {});
        return operation;
    }

    get(key) {
        if (key) {
            return this.settings[key];
        }
        return { ...this.settings };
    }

    /** Revision is transport metadata, never part of the exported settings. */
    snapshot() {
        return { data: this.get(), revision: this.revision };
    }

    set(key, value) {
        if (!key || (typeof key !== 'string' &&
            (typeof key !== 'object' || Array.isArray(key)))) {
            return Promise.reject(new TypeError('Settings must be a partial settings object or a setting name'));
        }
        const patch = typeof key === 'string' ? { [key]: value } : { ...key };
        if (Object.hasOwn(patch, 'regionCountrySelections')) {
            try {
                patch.regionCountrySelections = normalizeRegionCountrySelections(patch.regionCountrySelections, { strict: true });
            } catch (error) {
                return Promise.reject(error);
            }
        }
        return this.commitMutation(next => {
            const changed = Object.keys(patch).some(name => name === 'regionCountrySelections'
                ? !areRegionCountrySelectionsEqual(next[name], patch[name]) : !Object.is(next[name], patch[name]));
            if (!changed) return false;
            return { ...next, ...patch };
        });
    }

    toggle(key) {
        return this.commitMutation(next => {
            if (typeof next[key] !== 'boolean') return false;
            next[key] = !next[key];
            return next;
        });
    }

    /** Merge one region inside the queue so edits in different tabs cannot erase each other. */
    setRegionCountries(regionKey, countries, { activate = false, regionStore } = {}) {
        let region;
        let selection;
        try {
            if (typeof activate !== 'boolean') throw new TypeError('Invalid region activation preference.');
            if (activate && (!(regionStore instanceof BlockedSetStorage) ||
                regionStore.storageKey !== STORAGE_KEYS.BLOCKED_REGIONS)) {
                throw new TypeError('Region activation requires the region filter store.');
            }
            if (typeof regionKey !== 'string') throw new TypeError('A region name is required.');
            region = canonicalCountry(regionKey);
            selection = normalizeRegionCountrySelections({ [region]: countries === null ? [] : countries }, { strict: true });
        } catch (error) {
            return Promise.reject(error);
        }
        const change = next => {
            const coverage = { ...next.regionCountrySelections };
            if (countries === null) delete coverage[region];
            else coverage[region] = selection[region];
            if (areRegionCountrySelectionsEqual(next.regionCountrySelections, coverage)) return false;
            next.regionCountrySelections = normalizeRegionCountrySelections(coverage, { strict: true });
            return next;
        };
        if (!activate) return this.commitMutation(change);

        // Reserve both queues before awaiting either. Other settings/list edits
        // must follow this operation, so activation and precise country coverage
        // are persisted together without a half-enabled region on write failure.
        const operation = Promise.all([this.mutationQueue, regionStore.mutationQueue]).then(async () => {
            if (!this.loaded || !regionStore.loaded) throw new Error('Settings and regions must be loaded before editing');
            const changedSettings = change({ ...this.settings });
            const changedRegion = !regionStore.values.has(region);
            if (!changedSettings && !changedRegion) return this.get();
            const next = changedSettings || this.settings;
            const regions = new Set(regionStore.values);
            regions.add(region);
            const revision = changedSettings ? nextStateRevision(this.revision) : this.revision;
            const regionsRevision = changedRegion ? nextStateRevision(regionStore.revision) : regionStore.revision;
            await this.save(next, revision, {
                [regionStore.storageKey]: [...regions],
                [regionStore.revisionKey]: regionsRevision
            });
            this.settings = next;
            this.revision = revision;
            regionStore.values = regions;
            regionStore.revision = regionsRevision;
            if (changedSettings) this.notifyListeners();
            return this.get();
        });
        const settled = operation.catch(() => {});
        this.mutationQueue = settled;
        regionStore.mutationQueue = settled;
        return operation;
    }

    addListener(callback) {
        this.listeners.add(callback);
        return () => this.listeners.delete(callback);
    }

    notifyListeners() {
        for (const listener of this.listeners) {
            try {
                listener(this.get());
            } catch (error) {
                console.error('Settings listener error:', error);
            }
        }
    }

    get isEnabled() {
        return this.settings.enabled;
    }
}

/**
 * Captured headers storage (for API authentication)
 */
class HeadersStorage {
    constructor() {
        this.headers = null;
    }

    async load() {
        try {
            const result = await browserAPI.storage.local.get(STORAGE_KEYS.HEADERS);
            this.headers = result[STORAGE_KEYS.HEADERS] || null;
            
            if (this.headers) {
                console.log('🔑 Loaded cached API headers');
            }
        } catch (error) {
            console.error('Failed to load headers:', error);
        }
    }

    async save(headers) {
        try {
            this.headers = headers;
            await browserAPI.storage.local.set({
                [STORAGE_KEYS.HEADERS]: headers
            });
            console.log('🔑 Saved API headers');
        } catch (error) {
            console.error('Failed to save headers:', error);
        }
    }

    get() {
        return this.headers;
    }

    clear() {
        this.headers = null;
        return browserAPI.storage.local.remove(STORAGE_KEYS.HEADERS);
    }

    hasHeaders() {
        return this.headers !== null && this.headers.authorization;
    }
}

// Storage-specific policy stays here. The pure registry owns only stable identifiers.
// Existing display-name casing, lowercase bio terms and first-run defaults are unchanged.
const FILTER_STORAGE_OPTIONS = {
    countries: { label: 'blocked countries', normalize: normalizeCountry },
    regions: { label: 'blocked regions', normalize: normalizeLower },
    tags: { label: 'blocked tags', normalize: normalizeTag },
    bioTags: { label: 'blocked bio tags', normalize: normalizeLower },
    pcf: { label: 'blocked account labels', normalize: normalizeLower },
    languages: { label: 'blocked languages', normalize: normalizeLanguage },
    affiliations: { label: 'blocked affiliations', normalize: normalizeLower },
    links: { label: 'blocked linked domains and URLs', normalize: normalizeLinkRule },
    // First run only. Removing the default keeps it removed (issue #26).
    allowedUsers: { label: 'always-show accounts', normalize: normalizeUsername, defaults: ['xaitax'] },
    accounts: { label: 'filtered accounts', normalize: normalizeAccountId }
};

export const filterStores = Object.freeze(Object.fromEntries(FILTER_SOURCES.map(source => [
    source.field, new BlockedSetStorage({ storageKey: source.storageKey, ...FILTER_STORAGE_OPTIONS[source.kind] })
])));

// Preserve the public singleton exports used by existing consumers.
export const {
    blockedCountries, blockedRegions, blockedTags, blockedBioTags, blockedPcf,
    blockedLanguages, blockedAffiliations, blockedLinks, allowedUsers, blockedAccounts
} = filterStores;
export const userCache = new UserCacheStorage();
export const settings = new SettingsStorage();
export const headersStorage = new HeadersStorage();

// Export classes for testing
export { LRUCache, UserCacheStorage, BlockedSetStorage, SettingsStorage, HeadersStorage };

/**
 * Initialize all storage modules
 */
export async function initializeStorage() {
    await Promise.all([
        userCache.load(),
        ...FILTER_SOURCES.map(source => filterStores[source.field].load()),
        settings.load(),
        headersStorage.load()
    ]);
    
    console.log('💾 All storage modules initialized');
}
