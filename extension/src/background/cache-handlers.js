/** Cache messages and dated backup restores. */
import { userCache } from '../shared/storage.js';
import { calculateStatistics } from '../shared/utils.js';
import cloudCache from './cloud-cache.js';

export function handleGetCache({ screenName } = {}) {
    if (screenName) {
        const data = userCache.get(screenName);
        return {
            success: true,
            data: data || null,
            found: !!data
        };
    }

    const data = userCache.getAll();
    return { success: true, data, size: data.length };
}

/**
 * Set cache handler
 */
export async function handleSetCache({ action, screenName, data }) {
    if (action === 'clear') {
        if (!await userCache.clear()) return { success: false, error: 'Cache clear could not be saved.' };
        return { success: true, cleared: true };
    }

    if (action === 'delete' && screenName) {
        if (userCache.delete(screenName) && !await userCache.save()) {
            return { success: false, error: 'Cache deletion could not be saved.' };
        }
        return { success: true, deleted: true };
    }

    if (screenName && data) {
        return { success: userCache.set(screenName, data) };
    }

    return { success: false, error: 'Invalid cache operation' };
}

export function handleGetStatistics() {
    return { success: true, data: calculateStatistics(userCache.values()) };
}

export function handleGetCloudCacheStatus() {
    return {
        success: true,
        enabled: cloudCache.isEnabled(),
        configured: cloudCache.isConfigured(),
        stats: cloudCache.getStats()
    };
}

/**
 * Set cloud cache enabled handler
 */
export async function handleSetCloudCacheEnabled({ enabled }) {
    await cloudCache.setEnabled(enabled);
    return {
        success: true,
        enabled: cloudCache.isEnabled()
    };
}

/**
 * Get cloud stats handler
 */
export function handleGetCloudStats() {
    return {
        success: true,
        stats: cloudCache.getStats()
    };
}

/** Serve the last snapshot immediately. Overlapping UI opens share its refresh. */
export async function handleGetCloudServerStats() {
    try {
        const cached = cloudCache.getCachedServerStats();
        const refresh = cloudCache.fetchServerStats({ timeoutMs: 15000, force: true });
        if (cached) {
            refresh.catch(() => {});
            return { success: true, serverStats: cached, cached: true };
        }
        return { success: true, serverStats: await refresh, cached: false };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * Sync local cache to cloud handler
 */
export async function handleSyncLocalToCloud() {
    try {
        // Keep the original snapshot order and the small set of sync fields.
        // Avoid materializing the full backup (including profile metadata).
        const entries = {};
        let hasEntries = false;
        userCache.forEach((key, value) => {
            hasEntries = true;
            const { screenName = key, location, device, locationAccurate, timestamp, fromCloud } = value;
            if (screenName) entries[screenName] = { location, device, locationAccurate, timestamp, fromCloud };
        });
        if (!Object.keys(entries).length) {
            const message = hasEntries ? 'No valid entries to sync' : 'No local entries to sync';
            return { success: true, result: { synced: 0, skipped: 0, errors: 0, message } };
        }
        return { success: true, result: await cloudCache.bulkSync(entries) };
    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
}

function validObservation(entry) {
    return entry && typeof entry === 'object' && !Array.isArray(entry) &&
        typeof entry.screenName === 'string' && /^[a-zA-Z0-9_]{1,15}$/.test(entry.screenName) &&
        ['location', 'device'].every(key => entry[key] === null || entry[key] === undefined || typeof entry[key] === 'string') &&
        (entry.locationAccurate === undefined || typeof entry.locationAccurate === 'boolean') &&
        (entry.fromCloud === undefined || typeof entry.fromCloud === 'boolean') &&
        Number.isFinite(entry.timestamp) && entry.timestamp > 0 && entry.timestamp <= Date.now();
}

export async function restoreAccounts(entries) {
    let count = 0;
    for (const entry of entries) {
        if (validObservation(entry) && userCache.restoreIfNewer(entry)) count++;
    }
    if (count && !await userCache.save()) {
        throw new Error('Could not save the restored account cache. Earlier settings or filters may already have been restored.');
    }
    return { count, skipped: entries.length - count };
}
