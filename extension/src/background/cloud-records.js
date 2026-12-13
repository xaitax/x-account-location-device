/** The wire format is shared by automatic contributions and manual sync. */
import { joinTime } from '../shared/account-counts.js';
import { UserCacheStorage } from '../shared/user-cache.js';

function sanitizeInput(input) {
    if (!input || typeof input !== 'string') return null;

    // Remove any HTML/script tags
    let sanitized = input.replace(/<[^>]*>/g, '');

    // Remove potential script injection patterns
    sanitized = sanitized.replace(/javascript:/gi, '');
    sanitized = sanitized.replace(/on\w+=/gi, '');

    // Limit length to prevent overflow attacks
    sanitized = sanitized.substring(0, 100);

    // Trim whitespace
    sanitized = sanitized.trim();

    return sanitized || null;
}

function validJoinTime(value, now) {
    const joined = joinTime(value, now);
    return joined <= now ? joined : null;
}

/** The Worker requires location. Manual sync deliberately omits optional profile fields. */
export function encodeContribution(data, includeMetadata = false, now = Date.now()) {
    if (!data || data.fromCloud === true || !UserCacheStorage.isFreshObservation(data, now) ||
        typeof data.location !== 'string' || !data.location.trim() || data.location.length > 100) return null;
    const entry = { l: data.location, d: data.device || '', a: data.locationAccurate !== false };
    if (!includeMetadata || !data.meta) return entry;
    const { affiliate, affiliateUsername, createdAt, restId, usernameChanges } = data.meta;
    const name = affiliate?.name || affiliateUsername;
    if (name) entry.af = String(name);
    const joined = validJoinTime(createdAt, now);
    if (joined) entry.c = Math.floor(joined / 1000);
    if (restId) entry.id = String(restId);
    if (Number.isSafeInteger(usernameChanges) && usernameChanges >= 0) entry.uc = usernameChanges;
    return entry;
}

function decodeRecord(info, now) {
    const timestamp = Number.isFinite(info?.t) ? info.t * 1000 : null;
    if (!UserCacheStorage.isFreshObservation({ timestamp }, now)) return null;
    const location = sanitizeInput(info.l);
    const device = sanitizeInput(info.d);
    if (!location && !device) return null;
    const entry = { location, device, locationAccurate: info.a !== false, fromCloud: true, timestamp };
    const affiliation = sanitizeInput(info.af);
    const restId = typeof info.id === 'string' && /^[0-9]{1,20}$/.test(info.id) ? info.id : null;
    const joined = Number.isSafeInteger(info.c) ? validJoinTime(info.c * 1000, now) : null;
    const usernameChanges = Number.isSafeInteger(info.uc) && info.uc >= 0 ? info.uc : null;
    if (affiliation || restId || joined || usernameChanges !== null) {
        // This subset never replaces a full hovercard.
        entry.meta = {
            partial: true,
            affiliate: affiliation ? { name: affiliation } : null,
            affiliateUsername: null,
            restId,
            createdAt: joined ? new Date(joined).toISOString() : null,
            usernameChanges
        };
    }
    return entry;
}

/** Match only requested handles. A duplicate or contradictory miss cannot inflate the totals. */
export function decodeLookup(batch, data, now = Date.now()) {
    const pending = new Set(batch);
    const hits = new Map();
    let unexpected = 0;
    for (const [username, info] of Object.entries(data.results || {})) {
        const key = username.toLowerCase();
        if (!pending.has(key)) {
            if (!hits.has(key)) unexpected++;
            continue;
        }
        const record = decodeRecord(info, now);
        if (!record) continue;
        pending.delete(key);
        hits.set(key, record);
    }
    return { hits, misses: pending.size, unexpected };
}
