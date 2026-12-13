/** Lookup deduplication, per-account limits and local/cloud observation selection. */
import browserAPI from '../shared/browser-api.js';
import { affiliationWasChecked } from '../shared/constants.js';
import { userCache, blockedAffiliations, settings, headersStorage, UserCacheStorage } from '../shared/storage.js';
import { LookupMissCache } from '../shared/lookup-misses.js';
import { isProfileUsername } from '../shared/profile-data.js';
import { AccountRateLimits } from './account-rate-limits.js';
import { apiClient, API_ERROR_CODES } from './api-client.js';
import cloudCache from './cloud-cache.js';

export const accountRateLimits = new AccountRateLimits(browserAPI.storage.local);

const misses = new LookupMissCache();

/** A page's original deadline applies to other tabs of that viewer only. */
export function reportLookupMiss(accountId, payload) {
    if (!accountId || !isProfileUsername(payload.screenName) || !Number.isFinite(payload.retryAfter)) return false;
    return !!misses.record(accountId, payload.screenName, payload);
}

/**
 * Should a cached entry be refetched from X because we can't tell whether the account
 * has an affiliation?
 *
 * The community cache only started carrying affiliations in Worker v2.8.0, so a missing
 * `af` is ambiguous: it can mean "this account has no affiliation" or "nobody has looked
 * yet". Treating the second case as the first makes the affiliation filter quietly
 * under-block, which is worse than not offering it.
 *
 * CONTRACT: the `affiliateUsername` KEY is the marker for "affiliation was parsed". Both
 * full parsers always emit it (null when the account has none), while records written by
 * older code paths omit it entirely. Its mere presence — not its value — is what proves
 * the account was actually inspected.
 *
 * Deliberately NOT keyed on restId: the in-page fallback used to emit restId without ever
 * looking at affiliation, so those records would masquerade as confirmed-unaffiliated and
 * never be re-checked.
 *
 * IMPORTANT: a true answer only ever authorises a CLOUD re-check, never an X API call.
 * Affiliation reaches the cloud when someone opens an account's info hovercard, which
 * already performs a full fetch — so coverage grows without anyone spending extra API
 * calls, and turning this filter on can never re-resolve a whole timeline.
 * @param {{meta?: {affiliate?: object|null, affiliateUsername?: string|null}}|null|undefined} data
 * @returns {boolean}
 */
function wantsRicherRecord(data, needsAffiliation = blockedAffiliations.size > 0) {
    // Not filtering on affiliation → the missing field is irrelevant, never spend a lookup.
    if (!needsAffiliation) return false;

    return !affiliationWasChecked(data?.meta);
}

/**
 * In-flight dedup for concurrent FETCH_USER_INFO messages: the observer fires one per
 * visible username, so the same author across several on-screen tweets would otherwise
 * each run the whole local→cloud→API pipeline (and each wait on the cloud batch).
 * Concurrent callers for the same screen name share a single promise.
 */
const inFlightUserFetches = new Map();

function handleFetchUserInfo(args) {
    const name = (args?.screenName || '').toLowerCase();
    const key = args?.pageContextRequired ? `${args.accountId || 'page'}:${args.needsAffiliation ? 1 : 0}:${name}` : name;
    if (!key) return _resolveUserInfo(args);

    const existing = inFlightUserFetches.get(key);
    if (existing) return existing;

    const promise = _resolveUserInfo(args).finally(() => {
        inFlightUserFetches.delete(key);
    });
    inFlightUserFetches.set(key, promise);
    return promise;
}

/**
 * Resolve user info: local cache → viewer-specific cooldown → cloud cache → X API.
 */
async function _resolveUserInfo({ screenName, csrfToken, pageContextRequired = false, needsAffiliation, accountId = null }) {
    // Issue #23 diagnostic: trace which source (local/cloud/api) supplied the country and
    // how stale a cloud hit was, so the next flag/pop-up mismatch can be pinned down.
    const debug23 = settings.get('debugMode') === true;

    // 1. Check local cache first
    let localEntry = userCache.get(screenName) || null;
    if (localEntry) {
        if (!wantsRicherRecord(localEntry, needsAffiliation)) {
            if (debug23) console.log(`[xposed#23] @${screenName} source=local loc=${localEntry?.location}`);
            return {
                success: true,
                data: localEntry,
                cached: true,
                source: 'local'
            };
        }
        // We're filtering by affiliation and this record predates affiliation support.
        // Fall through to the CLOUD only — someone may have hovered this account since,
        // which contributes the full record. We never escalate to the X API for this.
    }

    const miss = misses.get(pageContextRequired ? accountId : 'legacy', screenName);
    if (miss) return localEntry ? { success: true, data: localEntry, cached: true, source: 'local' } : miss;

    // 2. Check cloud cache if enabled
    if (cloudCache.isEnabled() && cloudCache.isConfigured()) {
        try {
            const cloudResults = await cloudCache.lookup([screenName]);
            if (cloudResults.has(screenName.toLowerCase())) {
                const cloudData = cloudResults.get(screenName.toLowerCase());

                // Keep whichever record actually knows about affiliation. Without this a
                // lean cloud entry could overwrite a richer local one we already had.
                // A hover may have filled/enriched RAM while the cloud lookup waited.
                // Never choose against the stale pre-await cache snapshot.
                localEntry = userCache.get(screenName) || null;
                const cloudIsRicher = !wantsRicherRecord(cloudData, needsAffiliation);
                const best = (cloudIsRicher || !localEntry) ? cloudData : localEntry;

                if (debug23) console.log(`[xposed#23] @${screenName} source=cloud loc=${cloudData?.location} ageMs=${Date.now() - (cloudData?.timestamp || 0)}`);

                // A source observation can expire while the lookup is in flight.
                // Only serve it if the cache accepts its original deadline.
                userCache.set(screenName, best);
                const accepted = userCache.get(screenName);
                if (accepted) {
                    return {
                        success: true,
                        data: accepted,
                        cached: true,
                        source: best === cloudData && accepted.fromCloud === true ? 'cloud' : 'local'
                    };
                }
            }
        } catch (error) {
            console.warn('☁️ Cloud cache lookup failed:', error.message);
            // Continue to X API if cloud fails
        }
    }

    // 2b. We already had a usable record and only came this far hoping the cloud had a
    // richer one. It didn't, so serve what we have. Spending an X API call purely to
    // learn an affiliation is what would re-resolve an entire timeline and burn the
    // rate limit — the hovercard is the path that enriches these records instead.
    localEntry = userCache.get(screenName) || null;
    if (localEntry) {
        if (debug23) console.log(`[xposed#23] @${screenName} source=local (no richer cloud record)`);
        return {
            success: true,
            data: localEntry,
            cached: true,
            source: 'local'
        };
    }

    // Container/account credentials belong to the requesting page, never another tab.
    if (pageContextRequired) return pageLookupDecision(accountId);

    // 3. Fetch from X API (genuine cache miss only)
    try {
        const data = {
            ...await apiClient.fetchUserInfo(screenName, csrfToken),
            timestamp: Date.now(),
            fromCloud: false
        };
        if (debug23) console.log(`[xposed#23] @${screenName} source=api loc=${data?.location}`);

        // Cache the result locally
        userCache.set(screenName, data);

        // Contribute to cloud cache if enabled
        if (cloudCache.isEnabled() && cloudCache.isConfigured()) {
            cloudCache.contribute(screenName, data);
        }

        return {
            success: true,
            data,
            cached: false,
            source: 'api'
        };
    } catch (error) {
        // Log the error for debugging
        console.warn(`❌ API error for @${screenName}:`, error.message, 'code:', error.code);

        const failure = misses.record('legacy', screenName, error);
        if (failure) return failure;

        // Issue #14: drop stale stored headers on auth failure so freshly captured
        // headers replace them; the content script recovers via the in-page fetch.
        if (error.code === API_ERROR_CODES.UNAUTHORIZED) {
            await headersStorage.clear();
        }

        // Return specific error information
        return {
            success: false,
            error: error.message,
            code: error.code || API_ERROR_CODES.UNKNOWN,
            retryAfter: error.retryAfter || null
        };
    }
}

/** A page lookup waits while X limits this account in any of its tabs (#87). */
function pageLookupDecision(accountId) {
    const retryAfter = accountRateLimits.resetFor(accountId);
    return retryAfter
        ? { success: false, code: 'RATE_LIMITED', error: 'Rate limit exceeded', retryAfter }
        : { success: false, code: 'PAGE_CONTEXT_REQUIRED' };
}

/** Only a full, fresh record can satisfy the hovercard without another lookup. */
async function handleFetchHovercardInfo({ screenName, csrfToken, pageContextRequired = false, accountId = null }) {
    const cached = userCache.get(screenName);
    if (UserCacheStorage.hasCompleteMetadata(cached)) {
        return { success: true, data: cached, source: 'local' };
    }

    const miss = misses.get(pageContextRequired ? accountId : 'legacy', screenName);
    if (miss) return miss;
    if (pageContextRequired) return pageLookupDecision(accountId);

    try {
        const data = {
            ...await apiClient.fetchUserInfo(screenName, csrfToken),
            timestamp: Date.now(),
            fromCloud: false
        };

        // Persist enriched response locally to speed up future hovers
        const acceptedWrite = userCache.set(screenName, data);
        const accepted = userCache.get(screenName) || data;

        // Contribute to the cloud. This is the hovercard path, so `data` is the full
        // record — location/device plus affiliation, account age, id and handle-change
        // count. Opening a hovercard is therefore how affiliation coverage grows for
        // everyone, without any lookup ever costing an extra X API call.
        if (acceptedWrite && cloudCache.isEnabled() && cloudCache.isConfigured()) {
            cloudCache.contribute(screenName, data);
        }

        // A concurrent observation can win the cache's freshness/identity guard.
        // Return that winner too; never display or contribute a rejected reply.
        return { success: true, data: accepted, source: acceptedWrite ? 'api' : 'local' };
    } catch (error) {
        const failure = misses.record('legacy', screenName, error);
        if (failure) return failure;

        // Issue #14: drop stale stored headers on auth failure (the in-page fetch
        // fallback in the content script recovers the lookup).
        if (error.code === API_ERROR_CODES.UNAUTHORIZED) {
            await headersStorage.clear();
        }
        return {
            success: false,
            error: error.message,
            code: error.code || API_ERROR_CODES.UNKNOWN,
            retryAfter: error.retryAfter || null
        };
    }
}

export { handleFetchUserInfo, handleFetchHovercardInfo };
