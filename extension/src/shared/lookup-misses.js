import { TIMING } from './constants.js';
import { LRUCache } from './lru-cache.js';

/** A malformed response says less about the account than an explicit miss. */
export function missDeadline(response, now = Date.now()) {
    const code = response?.code;
    if (code !== 'NOT_FOUND' && code !== 'PARSE_ERROR') return null;
    const limit = now + (code === 'NOT_FOUND' ? TIMING.NOT_FOUND_CACHE_EXPIRY_MS : TIMING.PARSE_ERROR_COOLDOWN_MS);
    // A cached answer must never start a fresh cooldown on another row or tab.
    return Number.isFinite(response.retryAfter) ? Math.min(response.retryAfter, limit) : limit;
}

/** Viewer-specific, memory-only misses. Never persist these as account facts. */
export class LookupMissCache {
    constructor(limit = 1000) {
        this.entries = new LRUCache(limit);
    }

    get(viewer, name, now = Date.now()) {
        const key = viewer + ':' + name.toLowerCase();
        const miss = this.entries.peek(key);
        if (!miss) return null;
        if (miss.retryAfter > now) return miss;
        this.entries.delete(key);
        return null;
    }

    record(viewer, name, response, now = Date.now()) {
        const retryAfter = missDeadline(response, now);
        if (retryAfter === null || retryAfter <= now) return null;
        const miss = { success: false, code: response.code, retryAfter };
        this.entries.set(viewer + ':' + name.toLowerCase(), miss);
        return miss;
    }

    clear() { this.entries.clear(); }
}
