/**
 * Background Service Worker
 * Centralized message handling and coordination for the extension
 * Works in both Chrome (MV3 service worker) and Firefox (background script)
 */

import browserAPI from '../shared/browser-api.js';
import { prepareBackupImport } from '../shared/backup.js';
import { MESSAGE_TYPES, VERSION, featureVersion, STORAGE_KEYS, normalizeAccountId } from '../shared/constants.js';
import { userCache, filterStores, settings, headersStorage, initializeStorage } from '../shared/storage.js';
import { FILTER_SOURCES } from '../shared/filter-registry.js';
import { apiClient } from './api-client.js';
import cloudCache from './cloud-cache.js';
import { filterStatistics } from './filter-statistics.js';
import { ProfileStore } from './profile-store.js';
import { PROFILE_MESSAGES, PROFILE_SETTING_KEYS, profileSettings } from '../shared/profiles.js';
import { accountRateLimits, handleFetchUserInfo, handleFetchHovercardInfo, reportLookupMiss } from './account-lookups.js';
import {
    handleGetCache, handleSetCache, handleGetStatistics, restoreAccounts, handleGetCloudCacheStatus,
    handleSetCloudCacheEnabled, handleGetCloudStats, handleGetCloudServerStats, handleSyncLocalToCloud
} from './cache-handlers.js';

const profileStore = new ProfileStore(browserAPI.storage.local, {
    getSettings: () => settings.get(),
    getFilters: () => Object.fromEntries(FILTER_SOURCES.map(source => [source.field, filterStores[source.field].getAll()])),
    getGlobalRevision: () => settings.revision
});
const profileMessages = new Set(Object.values(PROFILE_MESSAGES));
const filterRequests = new Map(FILTER_SOURCES.flatMap(source => [[source.get, source], [source.set, source]]));

// Track initialization state
let initialized = false;
let initializationPromise = null;

/**
 * Initialize the background worker
 */
async function initialize() {
    if (initialized) return;
    if (initializationPromise) return initializationPromise;

    // Startup messages and a keyboard command can arrive together. Loading twice
    // could replace a freshly committed setting with an earlier storage snapshot.
    initializationPromise = (async () => {
        console.log(`🚀 X-Posed v${VERSION} Background Worker starting...`);
        try {
            // Account cooldowns and cloud preferences have independent keys.
            // Finish every read before a failed startup can be retried.
            const loads = await Promise.allSettled([initializeStorage(), accountRateLimits.load(), cloudCache.init()]);
            const failure = loads.find(load => load.status === 'rejected');
            if (failure) throw failure.reason;
            // First-run profile migration reads the loaded settings and filters.
            await profileStore.load();

            const storedHeaders = headersStorage.get();
            if (storedHeaders) apiClient.setHeaders(storedHeaders);

            initialized = true;
            console.log('✅ Background worker initialized');
        } catch (error) {
            console.error('❌ Background worker initialization failed:', error);
            throw error;
        }
    })();
    try {
        await initializationPromise;
    } finally {
        initializationPromise = null;
    }
}

/**
 * Handle messages from content scripts and popup
 */
async function handleMessage(message, _sender) {
    // Ensure initialization
    if (!initialized) {
        await initialize();
    }

    const { type, payload } = message;

    try {
        if (Object.hasOwn(message, 'profileContext') || profileMessages.has(type)) {
            const response = await handleProfileMessage(message);
            if (response !== undefined) return response;
        }
        const filter = filterRequests.get(type);
        if (filter) {
            const store = filterStores[filter.field];
            if (type === filter.get) return handleGetBlockedSet(store);
            return await handleSetBlockedSet(store, filter.update, {
                action: payload?.action, value: payload?.[filter.valueKey], values: payload?.[filter.valuesKey]
            });
        }
        switch (type) {
            case MESSAGE_TYPES.FETCH_USER_INFO:
                return await handleFetchUserInfo(payload);

            case MESSAGE_TYPES.FETCH_HOVERCARD_INFO:
                return await handleFetchHovercardInfo(payload);

            case MESSAGE_TYPES.CAPTURE_HEADERS:
                return await handleCaptureHeaders(payload);

            case MESSAGE_TYPES.GET_CACHE:
                return handleGetCache(payload);

            case MESSAGE_TYPES.GET_CACHE_SUMMARY:
                return { success: true, size: userCache.size };

            case MESSAGE_TYPES.SET_CACHE:
                return await handleSetCache(payload);

            case MESSAGE_TYPES.GET_SETTINGS:
                return handleGetSettings();

            case MESSAGE_TYPES.SET_SETTINGS:
                return await handleSetSettings(payload);

            case MESSAGE_TYPES.OPEN_OPTIONS_PAGE:
                await browserAPI.runtime.openOptionsPage();
                return { success: true };

            case MESSAGE_TYPES.GET_STATISTICS:
                return handleGetStatistics();

            case MESSAGE_TYPES.GET_FILTER_STATISTICS:
                return { success: true, data: await filterStatistics.getSnapshot() };

            case MESSAGE_TYPES.RECORD_FILTER_STATISTICS:
                return await filterStatistics.record(payload);

            case MESSAGE_TYPES.RESET_FILTER_STATISTICS: {
                const result = await filterStatistics.reset(payload);
                if (result.success) {
                    broadcastToAll({
                        type: MESSAGE_TYPES.FILTER_STATISTICS_RESET,
                        payload: result.data,
                        revision: result.data.revision
                    });
                }
                return result;
            }

            case MESSAGE_TYPES.GET_THEME:
                return handleGetTheme();

            case MESSAGE_TYPES.SET_THEME:
                return await handleSetTheme(payload);

            case MESSAGE_TYPES.GET_RATE_LIMIT_STATUS:
                return handleGetRateLimitStatus(payload);

            // Cloud cache handlers
            case MESSAGE_TYPES.GET_CLOUD_CACHE_STATUS:
                return handleGetCloudCacheStatus();

            case MESSAGE_TYPES.SET_CLOUD_CACHE_ENABLED:
                return await handleSetCloudCacheEnabled(payload);

            case MESSAGE_TYPES.GET_CLOUD_STATS:
                return handleGetCloudStats();

            case MESSAGE_TYPES.GET_CLOUD_SERVER_STATS:
                return await handleGetCloudServerStats();

            case MESSAGE_TYPES.SYNC_LOCAL_TO_CLOUD:
                return await handleSyncLocalToCloud();

            case MESSAGE_TYPES.IMPORT_DATA:
                return await handleImportData(payload);

            default:
                console.warn('Unknown message type:', type);
                return { success: false, error: 'Unknown message type' };
        }
    } catch (error) {
        console.error(`Error handling ${type}:`, error);
        return {
            success: false,
            error: error.message,
            code: error.code || 'UNKNOWN'
        };
    }
}

function profileContext(message, { fallbackMissing = false } = {}) {
    const input = message.profileContext;
    if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
        throw new TypeError('Invalid profile context.');
    }
    try {
        return profileStore.context(input?.accountId ?? null, input?.profileId ?? null);
    } catch (error) {
        // A bookmarked options URL can outlive a deleted profile. Reads may
        // recover to the remembered selection; writes keep their exact target.
        if (fallbackMissing && error.code === 'PROFILE_NOT_FOUND') return profileStore.context(input?.accountId ?? null);
        throw error;
    }
}

function publishProfileCatalog() {
    broadcastToAll({ type: PROFILE_MESSAGES.PROFILE_CATALOG_UPDATED, ...profileStore.catalog() });
}

function publishProfileState(profileId, snapshot = profileStore.snapshot({ profileId })) {
    broadcastToAll({ type: PROFILE_MESSAGES.PROFILE_STATE_UPDATED, profileId, snapshot });
}

function publishAllProfileStates() {
    broadcastToAll(profileStore.catalog().profiles.map(({ id }) => ({
        type: PROFILE_MESSAGES.PROFILE_STATE_UPDATED, profileId: id,
        snapshot: profileStore.snapshot({ accountId: null, profileId: id })
    })));
}

/** Profile-bound operations never replace another account's live filter stores. */
async function handleProfileMessage(message) {
    const { type, payload = {} } = message;
    const context = profileContext(message, { fallbackMissing: type === PROFILE_MESSAGES.GET_PROFILE_CONTEXT });
    const { accountId, profileId } = context;
    if (type === PROFILE_MESSAGES.GET_PROFILE_CONTEXT) return profileStore.response(context);
    if (type === PROFILE_MESSAGES.EXPORT_PROFILES) {
        // Export the selected rules and their portable copies from the same revision.
        return { success: true, data: profileStore.export(), profileId, globalSettings: settings.get() };
    }
    if (type === PROFILE_MESSAGES.SELECT_PROFILE) {
        const next = profileStore.context(accountId, payload.profileId);
        await profileStore.select(accountId, next.profileId);
        publishProfileCatalog();
        return profileStore.response(next);
    }
    if (type === PROFILE_MESSAGES.CREATE_PROFILE) {
        const id = await profileStore.create(accountId, payload.name);
        publishProfileCatalog();
        return profileStore.response({ accountId, profileId: id });
    }
    if (type === PROFILE_MESSAGES.RENAME_PROFILE || type === PROFILE_MESSAGES.DELETE_PROFILE) {
        const target = profileStore.context(accountId, payload.profileId ?? profileId);
        if (type === PROFILE_MESSAGES.RENAME_PROFILE) await profileStore.rename(target, payload.name);
        else await profileStore.remove(target);
        publishProfileCatalog();
        const selected = type === PROFILE_MESSAGES.DELETE_PROFILE && target.profileId === profileId
            ? profileStore.context(accountId) : context;
        return profileStore.response(selected);
    }
    const filter = filterRequests.get(type);
    if (filter) {
        if (type === filter.set) {
            await profileStore.updateFilter(context, filter, {
                action: payload.action, value: payload[filter.valueKey], values: payload[filter.valuesKey],
                countryMode: payload.countryMode
            });
        }
        const snapshot = profileStore.snapshot(context);
        if (type === filter.set) publishProfileState(profileId, snapshot);
        const data = snapshot.filters[filter.field];
        return { success: true, profileId, data, size: data.length, snapshot,
            revision: snapshot.revision, globalRevision: snapshot.globalRevision };
    }
    if (type === MESSAGE_TYPES.GET_SETTINGS) {
        const snapshot = profileStore.snapshot(context);
        return { success: true, profileId, data: snapshot.settings, snapshot,
            revision: snapshot.revision, globalRevision: snapshot.globalRevision };
    }
    if (type === MESSAGE_TYPES.SET_SETTINGS) {
        let globalChange = false;
        try {
            if (Object.hasOwn(payload, 'countryAction')) {
                if (Object.keys(payload).length !== 1 || !payload.countryAction ||
                    typeof payload.countryAction !== 'object' || Array.isArray(payload.countryAction)) {
                    throw new TypeError('Invalid country action update.');
                }
                await profileStore.updateCountryAction(context, payload.countryAction);
            } else if (Object.hasOwn(payload, 'regionCountrySelection')) {
                if (Object.keys(payload).length !== 1 || !payload.regionCountrySelection ||
                    typeof payload.regionCountrySelection !== 'object' || Array.isArray(payload.regionCountrySelection)) {
                    throw new TypeError('Invalid region-country update.');
                }
                await profileStore.updateRegion(context, payload.regionCountrySelection);
            } else {
                const validated = prepareBackupImport({ settings: payload }).settings;
                const local = profileSettings(validated, { partial: true });
                const global = Object.fromEntries(Object.entries(validated).filter(([key]) => !PROFILE_SETTING_KEYS.includes(key)));
                // Validate both parts before the first persistence operation.
                if (Object.keys(global).length) {
                    const previousRevision = settings.revision;
                    await settings.set(global);
                    globalChange = previousRevision !== settings.revision;
                }
                if (Object.keys(local).length) await profileStore.updateSettings(context, local);
            }
        } finally {
            if (globalChange) publishAllProfileStates();
        }
        const snapshot = profileStore.snapshot(context);
        if (!globalChange) publishProfileState(profileId, snapshot);
        return { success: true, profileId, data: snapshot.settings, snapshot,
            revision: snapshot.revision, globalRevision: snapshot.globalRevision,
            ...(Object.hasOwn(payload, 'regionCountrySelection') ? {
                blockedRegions: snapshot.filters.blockedRegions, regionsRevision: snapshot.revision
            } : {}) };
    }
    if (type === MESSAGE_TYPES.OPEN_OPTIONS_PAGE) {
        const query = new URLSearchParams({ profileId });
        if (accountId) query.set('accountId', accountId);
        await browserAPI.tabs.create({ url: browserAPI.runtime.getURL('options/options.html') + '?' + query });
        return { success: true };
    }
    if (type === MESSAGE_TYPES.FETCH_USER_INFO) {
        return handleFetchUserInfo({ ...payload, pageContextRequired: true, accountId,
            needsAffiliation: profileStore.needsAffiliation(context) });
    }
    if (type === MESSAGE_TYPES.FETCH_HOVERCARD_INFO) {
        return handleFetchHovercardInfo({ ...payload, pageContextRequired: true, accountId });
    }
    if (type === MESSAGE_TYPES.REPORT_RATE_LIMIT) {
        await accountRateLimits.record(accountId, payload.retryAfter);
        return { success: true };
    }
    if (type === MESSAGE_TYPES.REPORT_LOOKUP_MISS) {
        return { success: reportLookupMiss(accountId, payload) };
    }
    if (type === MESSAGE_TYPES.SET_CACHE) {
        const response = await handleSetCache(payload);
        const accepted = payload.screenName ? userCache.get(payload.screenName) : null;
        if (response.success && payload.fromPage === true && accepted?.fromCloud === false &&
            accepted.timestamp === payload.data?.timestamp && cloudCache.isEnabled() && cloudCache.isConfigured()) {
            cloudCache.contribute(payload.screenName, accepted);
        }
        return response;
    }
    if (type === MESSAGE_TYPES.IMPORT_DATA) return handleProfileImportData(payload, context);
    return undefined;
}

/** Old backups restore into the selected profile; new backups retain all profiles. */
async function handleProfileImportData(input, context) {
    const payload = prepareBackupImport(input);
    const localSettings = payload.settings ? profileSettings(payload.settings, { partial: true }) : {};
    const globalSettings = Object.fromEntries(Object.entries(payload.settings || {}).filter(([key]) => !PROFILE_SETTING_KEYS.includes(key)));
    const filters = Object.fromEntries(FILTER_SOURCES.filter(source => Object.hasOwn(payload, source.field))
        .map(source => [source.field, payload[source.field]]));
    // Validate all supplied filter rules before any write, even for a legacy backup.
    for (const source of FILTER_SOURCES) {
        if (filters[source.field]?.some(value => !filterStores[source.field].normalize(value))) {
            throw new TypeError(`Backup ${source.field} contains an invalid filter.`);
        }
    }
    if (payload.profiles) await profileStore.restore(payload.profiles);
    else await profileStore.importProfile(context, { settings: localSettings, filters });
    const globalPayload = Object.fromEntries(['theme', 'cloudCacheEnabled', 'cache'].filter(key => Object.hasOwn(payload, key))
        .map(key => [key, payload[key]]));
    if (Object.keys(globalSettings).length) globalPayload.settings = globalSettings;
    let response = { success: true };
    try {
        if (Object.keys(globalPayload).length) response = await handleImportData(globalPayload);
    } finally {
        publishProfileCatalog();
        publishAllProfileStates();
    }
    return { ...response,
        importedSettings: Object.hasOwn(payload, 'settings'), importedProfiles: payload.profiles?.profiles.length || 0,
        ...Object.fromEntries(FILTER_SOURCES.map(({ field }) => [
            `imported${field[0].toUpperCase()}${field.slice(1)}`, payload.profiles ? 0 : (filters[field]?.length || 0)
        ])) };
}

/**
 * Capture headers handler
 */
async function handleCaptureHeaders({ headers }) {
    const success = apiClient.setHeaders(headers);

    if (success) {
        // Store headers for persistence across sessions
        await headersStorage.save(headers);
    }

    return { success };
}

/**
 * Get settings handler
 */
function handleGetSettings() {
    return {
        success: true,
        ...settings.snapshot()
    };
}

/**
 * Broadcast message to all X/Twitter tabs (parallelized for speed)
 */
async function broadcastToTabs(message) {
    try {
        const tabs = await browserAPI.tabs.query({ url: ['*://*.x.com/*', '*://*.twitter.com/*'] });
        await Promise.all(tabs.map(tab =>
            browserAPI.tabs.sendMessage(tab.id, message).catch(() => {
                // Tab might not have content script loaded
            })
        ));
    } catch (e) {
        console.debug('Could not notify tabs:', e);
    }
}

// Keep committed updates in order even when tab discovery is asynchronous. A
// batch (used for imports) queries tabs once rather than once for every list.
let stateBroadcastQueue = Promise.resolve();
function broadcastToAll(update) {
    const messages = Array.isArray(update) ? update : [update];
    const operation = stateBroadcastQueue.then(async () => {
        let tabs = [];
        try {
            tabs = await browserAPI.tabs.query({ url: ['*://*.x.com/*', '*://*.twitter.com/*'] });
        } catch (error) {
            console.debug('Could not find tabs to notify:', error);
        }
        await Promise.all(messages.flatMap(message => [
            browserAPI.runtime.sendMessage(message).catch(() => {}),
            ...tabs.map(tab => browserAPI.tabs.sendMessage(tab.id, message).catch(() => {}))
        ]));
    });
    stateBroadcastQueue = operation.catch(error => {
        console.debug('Could not notify extension state:', error);
    });
    return stateBroadcastQueue;
}

function publishSettings({ data, revision }) {
    // No open extension page / no listener is normal. Mutation acknowledgements
    // don't wait for broadcasts, and all surfaces receive the committed snapshot.
    broadcastToAll({
        type: MESSAGE_TYPES.SETTINGS_UPDATED,
        payload: data,
        revision
    });
    return { success: true, data, revision };
}

/** Persist a settings patch or atomic region edit before acknowledging or broadcasting it. */
async function handleSetSettings(newSettings) {
    if (newSettings && Object.hasOwn(newSettings, 'regionCountrySelection')) {
        // Transport-only command; the singular key is never a stored preference.
        const update = newSettings.regionCountrySelection;
        if (Object.keys(newSettings).length !== 1 || !update || typeof update !== 'object' ||
            Array.isArray(update) || !Object.hasOwn(update, 'region') || !Object.hasOwn(update, 'countries') ||
            (Object.hasOwn(update, 'activate') && typeof update.activate !== 'boolean')) {
            throw new TypeError('Invalid region-country update.');
        }
        await settings.setRegionCountries(update.region, update.countries, {
            activate: update.activate === true, regionStore: filterStores.blockedRegions
        });
        if (update.activate === true) {
            const snapshot = settings.snapshot();
            const regions = filterStores.blockedRegions.snapshot();
            broadcastToAll([
                { type: MESSAGE_TYPES.SETTINGS_UPDATED, payload: snapshot.data, revision: snapshot.revision },
                { type: MESSAGE_TYPES.BLOCKED_REGIONS_UPDATED, payload: regions.data, revision: regions.revision }
            ]);
            return { success: true, ...snapshot, blockedRegions: regions.data, regionsRevision: regions.revision };
        }
    } else {
        await settings.set(newSettings);
    }
    return publishSettings(settings.snapshot());
}

/**
 * Generic read handler for a blocked-set storage.
 * @param {object} store - a BlockedSetStorage singleton
 */
function handleGetBlockedSet(store) {
    const snapshot = store.snapshot();
    return { success: true, ...snapshot, size: snapshot.data.length };
}

/**
 * Generic handler for the blocked-set storages (countries/regions/tags).
 * Applies the requested mutation, persists, then broadcasts `updatedType`.
 *
 * @param {object} store - a BlockedSetStorage singleton
 * @param {string} updatedType - the *_UPDATED message type to broadcast
 * @param {object} payload - { action, value, values }
 *   `value`  - single value for add/remove/toggle
 *   `values` - array for the bulk 'set' action
 */
async function handleSetBlockedSet(store, updatedType, { action, value, values }) {
    switch (action) {
        case 'add':
            await store.add(value);
            break;
        case 'remove':
            await store.remove(value);
            break;
        case 'toggle':
            await store.toggle(value);
            break;
        case 'clear':
            await store.clear();
            break;
        case 'set':
            // Replace all in one mutation + one write
            await store.setAll(values || []);
            break;
    }

    // Capture data and revision together, before queuing asynchronous delivery.
    const snapshot = store.snapshot();
    // Notify tabs and extension pages without delaying the mutation response.
    broadcastToAll({
        type: updatedType,
        payload: snapshot.data,
        revision: snapshot.revision
    });

    return {
        success: true,
        ...snapshot,
        size: snapshot.data.length
    };
}

/**
 * Get theme handler
 */
async function handleGetTheme() {
    try {
        const result = await browserAPI.storage.local.get(STORAGE_KEYS.THEME);
        return {
            success: true,
            theme: result[STORAGE_KEYS.THEME] || 'dark'
        };
    } catch (error) {
        return {
            success: false,
            theme: 'dark'
        };
    }
}

/**
 * Set theme handler
 */
async function handleSetTheme({ theme }) {
    try {
        await browserAPI.storage.local.set({
            [STORAGE_KEYS.THEME]: theme
        });

        // Notify all tabs about theme change (parallelized)
        broadcastToTabs({
            type: MESSAGE_TYPES.THEME_UPDATED,
            payload: theme
        });

        return { success: true, theme };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * Rate-limit status for the popup. Lookups run in X tabs, so their limits are kept
 * per account; without an account (popup outside X) report the latest one.
 */
function handleGetRateLimitStatus(payload) {
    const accountId = normalizeAccountId(payload?.accountId) || null;
    const accountReset = accountId ? accountRateLimits.resetFor(accountId) : accountRateLimits.latest();
    const now = Date.now();
    const resetTime = Math.max(apiClient.getRateLimitStatus().resetTime || 0, accountReset);
    const isRateLimited = resetTime > now;
    return {
        success: true,
        isRateLimited,
        resetTime: isRateLimited ? resetTime : null,
        remainingMs: isRateLimited ? resetTime - now : null
    };
}

/**
 * Restore portable settings, filter lists and dated account-cache observations.
 */
async function handleImportData(payload) {
    payload = prepareBackupImport(payload);
    // Reject malformed rules before replacing any existing settings or lists.
    for (const { field } of FILTER_SOURCES) {
        if (payload[field]?.some(value => !filterStores[field].normalize(value))) {
            throw new TypeError(`Backup ${field} contains an invalid filter.`);
        }
    }
    const { settings: importSettings, cache: importCache } = payload;
    const results = {
        settings: false,
        theme: false,
        cloudCacheEnabled: false,
        ...Object.fromEntries(FILTER_SOURCES.map(source => [source.field, { count: 0 }])),
        cache: { count: 0, skipped: 0 }
    };

    let failure = null;
    const revisions = {};
    try {
        // Import settings if provided
        if (importSettings && typeof importSettings === 'object' && !Array.isArray(importSettings)) {
            await settings.set(importSettings);
            results.settings = true;
        }

        // One ordered commit per supplied list; missing fields in older backups stay intact.
        for (const source of FILTER_SOURCES) {
            const values = payload[source.field];
            if (!Array.isArray(values)) continue;
            const store = filterStores[source.field];
            await store.setAll(values);
            // Preserve the existing import response contract (links report normalized rules).
            results[source.field].count = source.kind === 'links' ? store.size : values.length;
        }

        if (Object.hasOwn(payload, 'theme')) {
            const response = await handleSetTheme({ theme: payload.theme });
            if (!response.success) throw new Error(response.error || 'Could not restore theme.');
            results.theme = true;
        }
        if (Object.hasOwn(payload, 'cloudCacheEnabled')) {
            await cloudCache.setEnabled(payload.cloudCacheEnabled);
            results.cloudCacheEnabled = true;
        }

        if (Array.isArray(importCache)) results.cache = await restoreAccounts(importCache);
    } catch (error) {
        failure = error;
    } finally {
        // Imports are intentionally partial: if a later write fails, earlier
        // commits still need to reach every open surface. One tab query per batch.
        const messages = [
            ['settings', MESSAGE_TYPES.SETTINGS_UPDATED, settings],
            ...FILTER_SOURCES.map(source => [source.field, source.update, filterStores[source.field]])
        ].map(([key, type, store]) => {
            const { data, revision } = store.snapshot();
            revisions[key] = revision;
            return { type, payload: data, revision };
        });
        if (results.theme) messages.push({ type: MESSAGE_TYPES.THEME_UPDATED, payload: payload.theme });
        broadcastToAll(messages);
    }

    return {
        success: !failure,
        ...(failure ? { error: failure.message } : {}),
        revisions,
        importedSettings: results.settings,
        importedTheme: results.theme,
        importedCloudCacheEnabled: results.cloudCacheEnabled,
        ...Object.fromEntries(FILTER_SOURCES.map(({ field }) => [
            `imported${field[0].toUpperCase()}${field.slice(1)}`, results[field].count
        ])),
        importedCache: results.cache.count,
        skippedCache: results.cache.skipped
    };
}

/**
 * Handle extension install/update
 */
async function handleInstalled(details) {
    console.log('🎉 Extension installed/updated:', details.reason);

    if (details.reason === 'install') {
        // First install - save current version
        console.log('First install - welcome!');
        await browserAPI.storage.local.set({
            [STORAGE_KEYS.LAST_VERSION]: VERSION
        });

        // v3.0.0: enable the community cloud cache by default for NEW installs only.
        // Existing users keep whatever they had (the update branch never touches it),
        // so this is not a silent opt-in for current users. It makes flags resilient
        // to X API rate-limiting out of the box; users can opt out in Options.
        // initialize() is idempotent and ensures cloudCache exists before we flip it.
        try {
            await initialize();
            await cloudCache.setEnabled(true);
        } catch (cloudErr) {
            console.warn('Could not enable cloud cache on install:', cloudErr);
        }

        // New users get the setup guide; existing users only ever open it themselves.
        browserAPI.tabs.create({ url: browserAPI.runtime.getURL('welcome/welcome.html') });
    } else if (details.reason === 'update') {
        // Extension updated
        const previousVersion = details.previousVersion || '1.0.0';
        console.log('Updated from version:', previousVersion);

        // Major/minor updates show "What's New"; ordinary patches stay quiet.
        if (featureVersion(previousVersion) !== featureVersion()) {
            console.log(`🆕 Feature update: ${previousVersion} → ${VERSION}`);

            // Mark that we should show the "What's New" banner
            await browserAPI.storage.local.set({
                [STORAGE_KEYS.LAST_VERSION]: VERSION,
                [STORAGE_KEYS.WHATS_NEW_SEEN]: false
            });

            // Open the "What's New" tab unless the user opted out (issue #24). onInstalled
            // can fire before the SW's top-level initialize() finishes, so make sure settings
            // are loaded first (initialize() is idempotent). WHATS_NEW_SEEN was still set to
            // false above, so an opted-out user simply sees the in-page banner the next time
            // they open Options — a graceful fallback rather than losing the notice.
            try {
                await initialize();
            } catch (_e) { /* fall through with defaults */ }

            if (settings.get('openChangelogOnUpdate') !== false) {
                const optionsUrl = browserAPI.runtime.getURL('options/options.html') + '?whats-new=true';
                browserAPI.tabs.create({ url: optionsUrl });
            }
        } else {
            // Other patches and same-version reinstalls remain quiet.
            await browserAPI.storage.local.set({
                [STORAGE_KEYS.LAST_VERSION]: VERSION
            });
        }
    }
}

/**
 * Handle startup (when browser starts with extension already installed)
 */
function handleStartup() {
    console.log('🌅 Browser startup - initializing...');
    initialize().catch(() => {}); // A later message retries a failed startup read.
}

// Set up message listener
browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Handle async response
    handleMessage(message, sender)
        .then(response => {
            sendResponse(response);
        })
        .catch(error => {
            sendResponse({
                success: false,
                error: error.message
            });
        });

    // Return true to indicate async response
    return true;
});

// Register install/update + startup listeners EXACTLY ONCE.
// Firefox exposes both a `browser` namespace and a `chrome` alias, so registering
// on both would double-fire handleInstalled (e.g. open two "What's New" tabs on an
// update). Prefer `browser` (Firefox) and fall back to `chrome` (Chromium).
const runtimeNS = (typeof browser !== 'undefined' && browser.runtime) ? browser
    : (typeof chrome !== 'undefined' && chrome.runtime) ? chrome
        : null;

if (runtimeNS?.runtime?.onInstalled) {
    runtimeNS.runtime.onInstalled.addListener(handleInstalled);
}
if (runtimeNS?.runtime?.onStartup) {
    runtimeNS.runtime.onStartup.addListener(handleStartup);
}

if (browserAPI.commands?.onCommand) {
    browserAPI.commands.onCommand.addListener(async command => {
        if (command !== 'toggle-blocking-mode') return;
        try {
            await initialize();
            const tabs = await browserAPI.tabs.query({ active: true, currentWindow: true });
            let selected = null;
            if (tabs[0]?.id !== undefined) {
                selected = await browserAPI.tabs.sendMessage(tabs[0].id, { type: PROFILE_MESSAGES.GET_PROFILE_CONTEXT }).catch(() => null);
            }
            const context = profileStore.context(selected?.accountId ?? null, selected?.profileId ?? null);
            // Toggle within the profile queue, retaining the account captured
            // when the command began even if the reader switches tabs meanwhile.
            await profileStore.toggleSetting(context, 'highlightBlockedTweets');
            publishProfileState(context.profileId);
        } catch (error) {
            console.error('Could not switch blocking mode:', error);
        }
    });
}

// Flush deferred writes before the background suspends (reliable on Firefox event
// pages; best-effort on Chromium MV3). Prevents losing freshly-cached users and
// queued community-cache contributions on idle termination.
if (runtimeNS?.runtime?.onSuspend) {
    runtimeNS.runtime.onSuspend.addListener(() => {
        try { userCache.save(true); } catch { /* best-effort */ }
        try { cloudCache.flushContributions(); } catch { /* best-effort */ }
        try { cloudCache.forceSaveStats(); } catch { /* best-effort */ }
    });
}

// Initialize on load
initialize().catch(() => {}); // Logged by initialize; message requests can retry.

// Export for potential use in popup
export { handleMessage, initialize, handleInstalled };
