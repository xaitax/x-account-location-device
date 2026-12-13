import { CLOUD_CACHE_CONFIG } from '../shared/constants.js';

/** Keep a single promise for all callers until the idle or maximum batch delay. */
export class CloudLookupBatch {
    constructor(fetchLookup, onError) {
        this.fetchLookup = fetchLookup;
        this.onError = onError;
        this.lookupBatch = new Set();
    }

    lookup(usernames) {
        if (!usernames?.length) return Promise.resolve(new Map());
        if (!this.lookupPromise) {
            this.lookupBatchFirstAt = Date.now();
            this.lookupPromise = new Promise(resolve => { this.resolveLookup = resolve; });
        }
        for (const username of usernames) {
            if (typeof username === 'string' && /^[a-z0-9_]{1,15}$/i.test(username)) this.lookupBatch.add(username.toLowerCase());
        }

        const result = this.lookupPromise;
        clearTimeout(this.lookupBatchTimeout);
        const elapsed = Date.now() - this.lookupBatchFirstAt;
        const delay = Math.min(CLOUD_CACHE_CONFIG.BATCH_DELAY_MS, CLOUD_CACHE_CONFIG.LOOKUP_MAX_WAIT_MS - elapsed);
        if (this.lookupBatch.size >= CLOUD_CACHE_CONFIG.BATCH_SIZE || delay <= 0) {
            void this.executeBatchedLookup();
        } else {
            this.lookupBatchTimeout = setTimeout(() => this.executeBatchedLookup(), delay);
        }
        return result;
    }

    resetLookupBatch() {
        clearTimeout(this.lookupBatchTimeout);
        this.lookupBatch.clear();
        this.lookupBatchTimeout = null;
        this.lookupPromise = null;
        this.resolveLookup = null;
    }

    cancel() {
        this.resolveLookup?.(new Map());
        this.resetLookupBatch();
    }

    async executeBatchedLookup() {
        const resolve = this.resolveLookup;
        if (!resolve) return;
        const batch = [...this.lookupBatch];
        this.resetLookupBatch();
        try {
            resolve(batch.length ? await this.fetchLookup(batch) : new Map());
        } catch (error) {
            console.error('Cloud lookup failed:', error);
            this.onError();
            resolve(new Map());
        }
    }
}
