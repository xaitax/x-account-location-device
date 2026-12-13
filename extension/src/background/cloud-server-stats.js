import { STORAGE_KEYS } from '../shared/constants.js';
import browserAPI from '../shared/browser-api.js';
import { cloudRequest } from './cloud-transport.js';

/** Popup and Settings share a persisted snapshot and a single refresh per session. */
export class CloudServerStats {
    restore(snapshot) {
        if (!snapshot?.data || typeof snapshot.data !== 'object') return;
        this.data = snapshot.data;
        this.fetchedAt = Number.isFinite(snapshot.fetchedAt) ? snapshot.fetchedAt : 0;
    }

    snapshot() {
        return this.data ? { ...this.data } : null;
    }

    refresh(url, timeoutMs, activity) {
        if (this.pending?.activity === activity) return this.pending.promise;
        const promise = this.request(url, timeoutMs, activity).finally(() => {
            if (this.pending?.activity === activity) this.pending = null;
        });
        this.pending = { activity, promise };
        return promise;
    }

    async request(url, timeoutMs, activity) {
        try {
            const stats = await cloudRequest(url + '/stats', timeoutMs, activity);
            if (activity.aborted) return this.snapshot();
            const data = {
                totalEntries: stats.totalEntries || 0,
                totalContributions: stats.totalContributions || 0,
                lastUpdated: stats.lastUpdated || null
            };
            const snapshot = { data, fetchedAt: Date.now() };
            this.restore(snapshot);
            await browserAPI.storage.local.set({ [STORAGE_KEYS.CLOUD_SERVER_STATS]: snapshot });
        } catch (error) {
            if (!activity.aborted) console.warn('Could not refresh community cache statistics', error.message);
        }
        return this.snapshot();
    }
}
