/**
 * X rate-limits each signed-in account separately. Page lookups report X's reset
 * time here, so every tab of that account pauses until then (also after reloads)
 * and the popup can say so. Other accounts are unaffected.
 */
import { normalizeAccountId } from '../shared/constants.js';

export const ACCOUNT_RATE_LIMITS_KEY = 'x_account_rate_limits_v1';
// X's lookup windows are 15 minutes. A longer limit is simply reported again after
// an hour, so a bogus reset time can never stop lookups for longer than that.
const MAX_PAUSE_MS = 60 * 60 * 1000;
const MAX_ACCOUNTS = 50;
const UNKNOWN_ACCOUNT = 'unknown';

const accountKey = accountId => normalizeAccountId(accountId) || UNKNOWN_ACCOUNT;

export class AccountRateLimits {
    constructor(storage, now = () => Date.now()) {
        this.storage = storage;
        this.now = now;
        this.resets = new Map();
        this.loading = null;
    }

    /** Never throws: a broken record only means lookups are not paused. */
    load() {
        this.loading ||= this.storage.get(ACCOUNT_RATE_LIMITS_KEY).then(result => {
            const stored = result?.[ACCOUNT_RATE_LIMITS_KEY];
            if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
            const limit = this.now() + MAX_PAUSE_MS;
            for (const [key, reset] of Object.entries(stored)) {
                if ((key === UNKNOWN_ACCOUNT || normalizeAccountId(key)) && Number.isFinite(reset)) {
                    this.resets.set(key, Math.min(reset, limit));
                }
            }
            this.prune();
        }).catch(error => console.warn('X-Posed: Could not load rate-limit pauses:', error?.message));
        return this.loading;
    }

    prune() {
        const now = this.now();
        for (const [key, reset] of this.resets) if (reset <= now) this.resets.delete(key);
    }

    /** Record X's reset time for one account. Earlier or invalid times are ignored. */
    async record(accountId, resetTime) {
        const now = this.now();
        if (typeof resetTime !== 'number' || !Number.isFinite(resetTime) || resetTime <= now) return false;
        const key = accountKey(accountId);
        const reset = Math.min(resetTime, now + MAX_PAUSE_MS);
        this.prune();
        if ((this.resets.get(key) || 0) >= reset) return false;
        this.resets.set(key, reset);
        while (this.resets.size > MAX_ACCOUNTS) {
            const [soonest] = [...this.resets].sort((left, right) => left[1] - right[1])[0];
            this.resets.delete(soonest);
        }
        try {
            await this.storage.set({ [ACCOUNT_RATE_LIMITS_KEY]: Object.fromEntries(this.resets) });
        } catch (error) {
            console.warn('X-Posed: Could not save the rate-limit pause:', error?.message);
        }
        return true;
    }

    /** Reset time for this account's lookups, or 0 when it is not paused. */
    resetFor(accountId) {
        this.prune();
        return this.resets.get(accountKey(accountId)) || 0;
    }

    /** Latest pause of any account, for a popup opened outside X. */
    latest() {
        this.prune();
        return Math.max(0, ...this.resets.values());
    }
}
