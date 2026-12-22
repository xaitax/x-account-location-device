/**
 * Page Script (MAIN World)
 * Runs in the page's JavaScript context to intercept network requests
 * and capture authentication headers for the X API
 * 
 * This script is injected into the page and communicates with the
 * content script via CustomEvents.
 */

import { PacedLookupQueue, readRateLimitReset } from '../shared/request-policy.js';
import { LookupMissCache } from '../shared/lookup-misses.js';
import { PROFILE_LIMITS, isProfileUsername, projectProfileUser, mergeProjectedProfile, profileSignature } from '../shared/profile-data.js';
import { parseAccountResponse } from '../shared/account-response.js';
import { FOLLOWING_LIMITS, isFollowingHandle, projectFollowingUser, readFollowingViewer } from '../shared/following-data.js';
import { POST_RELATION_LIMITS, collectPostRelations } from '../shared/post-relations.js';
import { CHAT_LIMITS, isChatUsersUrl, projectChatIdentities } from '../shared/chat-data.js';
import { EMBEDDED_LIMITS, readEmbeddedPayloads } from '../shared/embedded-data.js';
import { API_CONFIG } from '../shared/constants.js';
import { generateFallbackHeaders } from '../shared/x-api-headers.js';

(function() {
    'use strict';

    // Prevent multiple injections
    if (window.__X_POSED_INJECTED__) return;
    window.__X_POSED_INJECTED__ = true;

    // Gate informational logging. Off by default so we don't spam the page
    // console in production; flip via window.XPosed.enableDebug() (sets
    // window.XPosedDebug) or by setting DEBUG = true here during development.
    const DEBUG = false;
    function debugLog(...args) {
        if (DEBUG || window.XPosedDebug) {
            console.log(...args);
        }
    }

    const EVENT_HEADERS_CAPTURED = 'x-posed-headers-captured';
    const EVENT_RESET_HEADERS = 'x-posed-reset-headers';
    const EVENT_FETCH_USER_INFO = 'x-posed-fetch-user-info';
    const EVENT_FETCH_USER_INFO_RESULT = 'x-posed-fetch-user-info-result';
    const EVENT_PROFILES_HARVESTED = 'x-posed-profiles';
    const EVENT_SET_ENRICHMENT = 'x-posed-set-enrichment';
    const EVENT_SET_FOLLOWING = 'x-posed-set-following';
    const EVENT_FOLLOWING_HARVESTED = 'x-posed-following';
    const EVENT_SET_POST_RELATIONS = 'x-posed-set-post-relations';
    const EVENT_POST_RELATIONS_HARVESTED = 'x-posed-post-relations';
    const EVENT_SET_CHAT = 'x-posed-set-chat';
    const EVENT_CHAT_USERS = 'x-posed-chat-users';
    const EVENT_SHADOW_ROOT_READY = 'x-posed-shadow-root-ready';
    // X's own API in both web apps: the classic app calls x.com/i/api/..., the
    // rebuilt app api.x.com/... Chat shares that host in both apps. Its operations
    // are never observed here; chat identities have their own narrower path.
    const API_ORIGIN = 'https://api.x.com';
    const PRIVATE_OPERATION = /^\/graphql\/[^/]+\/[A-Za-z]*(?:XChat|Inbox|Conversation|Message|Dm[A-Z])/;
    // The lookup stays on the classic endpoint, which serves both apps. The rebuilt
    // app's own AboutAccountQuery rotates its ID with each build.
    const ABOUT_QUERY_ID = 'XRqGa7EeokUU5kppkh13EA';
    const lookupQueue = new PacedLookupQueue({
        minIntervalMs: API_CONFIG.MIN_INTERVAL_MS,
        maxConcurrent: API_CONFIG.MAX_CONCURRENT
    });
    const pendingLookups = new Map();
    // Also covers unidentified viewers and service worker restarts.
    const lookupMisses = new LookupMissCache();

    // Never collect profile text before the content script has loaded the user's
    // preference. Its ready/settings handshake enables passive harvesting explicitly.
    let enrichmentEnabled = false;
    // Bounded, primitive-only snapshots. A short dedup window permits recipient-cache
    // recovery; changed or newly available fields are always relayed immediately.
    const recentlyEmitted = new Map();
    // Viewer relationships are private session state, separate from public profile
    // enrichment. Capture identity and generation at REQUEST time, never at receipt.
    let followingContext = null;
    let followingSequence = 0;
    const followingMutations = new Map();
    // Public post links are opt-in independently of profile text and viewer follows.
    // The internal epoch also rejects traffic after a disable/re-enable that happens
    // to reuse the same recipient generation.
    let postRelationContext = null;
    let postRelationEpoch = 0;
    // Chat identities are public ID/handle pairs, independent of profile-text
    // enrichment. Never observe message endpoints or make another user request.
    let chatEnabled = false;
    let chatGeneration = 0;
    let chatViewer = null;
    let shadowNotificationPending = false;
    // X's rebuilt app writes the first results of a directly opened post, search or
    // profile into the page itself (see shared/embedded-data.js). Read from the page's
    // own scripts while it loads, they wait here, as in X's own query cache, until the
    // content script's preferences arrive. The page belongs to the account that was
    // signed in when it started loading.
    const embedded = { payloads: [], length: 0, viewer: readFollowingViewer() };

    // A shadow attached to an existing host produces no document mutation.
    // Signal open roots without exposing a root, touching its tree or changing
    // the native method's arguments, return value or exceptions.
    if (typeof Element !== 'undefined' && typeof Element.prototype.attachShadow === 'function') {
        const originalAttachShadow = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function () {
            const root = originalAttachShadow.apply(this, arguments);
            try {
                if (chatEnabled && root?.mode === 'open' && !shadowNotificationPending) {
                    shadowNotificationPending = true;
                    Promise.resolve().then(() => {
                        shadowNotificationPending = false;
                        if (chatEnabled) window.dispatchEvent(new CustomEvent(EVENT_SHADOW_ROOT_READY));
                    }).catch(() => { shadowNotificationPending = false; });
                }
            } catch { /* A diagnostic signal must never alter attachShadow. */ }
            return root;
        };
    }

    window.addEventListener(EVENT_SET_CHAT, event => {
        let enabled = false;
        try { enabled = JSON.parse(event.detail || '{}').enabled === true; } catch { /* Default off. */ }
        const viewer = enabled ? readFollowingViewer() : null;
        if (enabled !== chatEnabled || viewer !== chatViewer) chatGeneration++;
        chatEnabled = enabled;
        chatViewer = viewer;
    });

    function snapshotChatRequest(url, method) {
        if (!chatEnabled || String(method).toUpperCase() !== 'GET' || !isChatUsersUrl(url)) return null;
        const viewer = readFollowingViewer();
        if (viewer !== chatViewer) {
            chatViewer = viewer;
            chatGeneration++;
        }
        return viewer ? { viewer, generation: chatGeneration, path: new URL(url).pathname } : null;
    }

    function chatResponseMatches(snapshot, url, status) {
        if (!chatEnabled || !snapshot || snapshot.generation !== chatGeneration ||
            status < 200 || status >= 300 || !isChatUsersUrl(url)) return false;
        const viewer = readFollowingViewer();
        if (viewer !== chatViewer) {
            chatViewer = viewer;
            chatGeneration++;
            return false;
        }
        return snapshot.viewer === viewer && new URL(url).pathname === snapshot.path;
    }

    function relayChatIdentities(data, snapshot) {
        if (!chatEnabled || !snapshot || snapshot.generation !== chatGeneration ||
            snapshot.viewer !== readFollowingViewer()) return;
        const users = projectChatIdentities(data);
        for (let index = 0; index < users.length; index += CHAT_LIMITS.MAX_BATCH_ENTRIES) {
            if (!chatEnabled || snapshot.generation !== chatGeneration ||
                snapshot.viewer !== readFollowingViewer()) return;
            const detail = JSON.stringify({ viewer: snapshot.viewer,
                users: users.slice(index, index + CHAT_LIMITS.MAX_BATCH_ENTRIES) });
            if (detail.length <= CHAT_LIMITS.MAX_RELAY_LENGTH) {
                window.dispatchEvent(new CustomEvent(EVENT_CHAT_USERS, { detail }));
            }
        }
    }

    window.addEventListener(EVENT_SET_POST_RELATIONS, event => {
        const previous = postRelationContext;
        postRelationContext = null;
        try {
            const setting = JSON.parse(event.detail || '{}');
            if (setting.enabled === true && Number.isSafeInteger(setting.generation) && setting.generation >= 0) {
                if (!previous || previous.generation !== setting.generation) postRelationEpoch++;
                postRelationContext = { generation: setting.generation, epoch: postRelationEpoch };
            }
        } catch { /* Invalid settings disable passive post harvesting. */ }
        if (!postRelationContext) postRelationEpoch++;
        else if (postRelationContext.epoch !== previous?.epoch) replayEmbedded({ relations: true });
    });

    window.addEventListener(EVENT_SET_FOLLOWING, event => {
        const previousContext = followingContext;
        followingContext = null;
        try {
            const setting = JSON.parse(event.detail || '{}');
            if (setting.enabled === true && typeof setting.viewer === 'string' &&
                Number.isSafeInteger(setting.generation) && setting.generation >= 0 &&
                setting.viewer === readFollowingViewer()) {
                followingContext = { viewer: setting.viewer, generation: setting.generation };
            }
        } catch { /* An invalid preference always disables relationship harvesting. */ }
        if (!followingContext || previousContext?.viewer !== followingContext.viewer ||
            previousContext?.generation !== followingContext.generation) followingMutations.clear();
        if (followingContext && (previousContext?.viewer !== followingContext.viewer ||
            previousContext?.generation !== followingContext.generation)) replayEmbedded({ following: true });
    });

    function hasCurrentFollowingContext() {
        if (!followingContext) return false;
        if (followingContext.viewer === readFollowingViewer()) return true;
        // Remember that a switch was observed, even if the user switches back
        // before the content controller's next check. Its reply uses a new generation.
        followingContext = null;
        followingMutations.clear();
        window.dispatchEvent(new CustomEvent('x-posed-following-reset'));
        return false;
    }

    /**
     * The API path of one of X's own requests, the same for both web apps
     * (for example /graphql/<id>/HomeTimeline), or null for anything else.
     * @param {string|URL} url
     * @returns {string|null}
     */
    function apiPath(url) {
        try {
            const parsed = new URL(url, location.href);
            if (parsed.username || parsed.password) return null;
            if (parsed.origin === location.origin && parsed.pathname.startsWith('/i/api/')) {
                return parsed.pathname.slice('/i/api'.length);
            }
            return parsed.origin === API_ORIGIN ? parsed.pathname : null;
        } catch {
            return null;
        }
    }

    /** X's public GraphQL, which profile enrichment may read. Never Chat. */
    function isGraphqlUrl(url) {
        const path = url ? apiPath(url) : null;
        return !!path && /^\/graphql\/[^/]+\/[^/]+$/.test(path) && !PRIVATE_OPERATION.test(path);
    }

    function followingRequestKind(url, method = 'GET') {
        try {
            const path = apiPath(url);
            if (!path) return null;
            if (isGraphqlUrl(url)) return { kind: 'graphql', path };
            const mutation = /^\/1\.1\/friendships\/(create|destroy)\.json$/.exec(path);
            if (method.toUpperCase() === 'POST' && mutation) {
                return { kind: 'mutation', path, following: mutation[1] === 'create' };
            }
        } catch { /* Ignore non-X and malformed URLs. */ }
        return null;
    }

    function snapshotFollowingRequest(url, method) {
        if (!hasCurrentFollowingContext()) return null;
        const request = followingRequestKind(url, method);
        return request ? { ...followingContext, ...request, sequence: ++followingSequence } : null;
    }

    function snapshotPostRelationsRequest(url, method) {
        if (!postRelationContext) return null;
        const request = followingRequestKind(url, method);
        return request?.kind === 'graphql' ? { ...postRelationContext, path: request.path } : null;
    }

    function postRelationsResponseMatches(snapshot, url, status) {
        if (!snapshot || !postRelationContext || status < 200 || status >= 300 ||
            snapshot.generation !== postRelationContext.generation || snapshot.epoch !== postRelationContext.epoch) return false;
        const response = followingRequestKind(url);
        return response?.kind === 'graphql' && response.path === snapshot.path;
    }

    function relayPostRelations(data, snapshot) {
        if (!snapshot || !postRelationContext || snapshot.generation !== postRelationContext.generation ||
            snapshot.epoch !== postRelationContext.epoch) return;
        const posts = collectPostRelations(data);
        for (let index = 0; index < posts.length; index += POST_RELATION_LIMITS.MAX_BATCH_ENTRIES) {
            const detail = JSON.stringify({
                generation: snapshot.generation,
                posts: posts.slice(index, index + POST_RELATION_LIMITS.MAX_BATCH_ENTRIES)
            });
            if (!postRelationContext || snapshot.generation !== postRelationContext.generation ||
                snapshot.epoch !== postRelationContext.epoch) return;
            if (detail.length <= POST_RELATION_LIMITS.MAX_RELAY_LENGTH) {
                window.dispatchEvent(new CustomEvent(EVENT_POST_RELATIONS_HARVESTED, { detail }));
            }
        }
    }

    function isCurrentFollowingRequest(snapshot) {
        return Boolean(hasCurrentFollowingContext() && snapshot &&
            snapshot.viewer === followingContext.viewer && snapshot.generation === followingContext.generation);
    }

    function followingResponseMatches(snapshot, url, status) {
        if (!isCurrentFollowingRequest(snapshot) || status < 200 || status >= 300) return false;
        const response = followingRequestKind(url, snapshot.kind === 'mutation' ? 'POST' : 'GET');
        return response?.path === snapshot.path;
    }

    function relayFollowing(users, snapshot, authoritative = false) {
        if (!users.length || !isCurrentFollowingRequest(snapshot)) return;
        // Successful native mutations fence off every still-outstanding timeline
        // response, including requests started while the mutation was in flight.
        const sequence = authoritative ? ++followingSequence : snapshot.sequence;
        for (let index = 0; index < users.length; index += FOLLOWING_LIMITS.MAX_BATCH_ENTRIES) {
            const detail = JSON.stringify({
                viewer: snapshot.viewer, generation: snapshot.generation, sequence,
                users: users.slice(index, index + FOLLOWING_LIMITS.MAX_BATCH_ENTRIES),
                ...(authoritative ? { authoritative: true } : {})
            });
            if (detail.length <= FOLLOWING_LIMITS.MAX_RELAY_LENGTH && isCurrentFollowingRequest(snapshot)) {
                window.dispatchEvent(new CustomEvent(EVENT_FOLLOWING_HARVESTED, { detail }));
            }
        }
    }

    function harvestFollowingMutation(data, snapshot) {
        if (!isCurrentFollowingRequest(snapshot) || !data || typeof data !== 'object' ||
            Array.isArray(data) || data.errors || data.error || !isFollowingHandle(data.screen_name)) return;
        // A 2xx error envelope is not success. Native friendship responses return a
        // user object with its public account ID; do not infer from request bodies.
        if (!/^\d+$/.test(String(data.id_str ?? data.id ?? ''))) return;
        const flags = [data.relationship_perspectives?.following, data.following].filter(value => value !== undefined);
        if (flags.some(value => typeof value !== 'boolean')) return;
        const observed = flags.includes(false) ? false : flags.includes(true) ? true : undefined;
        // A successful create may only submit a request to a protected account.
        // Grant an exemption only with explicit confirmed-following evidence.
        const pending = data.follow_request_sent === true || data.relationship_perspectives?.follow_request_sent === true;
        if (snapshot.following && observed === undefined && !pending) return;
        if (!snapshot.following && observed === true) return;
        const following = snapshot.following && observed === true && !pending;
        const name = data.screen_name.toLowerCase();
        // An older native action completing late must not undo a newer confirmed
        // action. The completion fence separately handles outstanding read requests.
        if ((followingMutations.get(name) || 0) > snapshot.sequence) return;
        followingMutations.delete(name);
        followingMutations.set(name, snapshot.sequence);
        if (followingMutations.size > FOLLOWING_LIMITS.MAX_ENTRIES) followingMutations.delete(followingMutations.keys().next().value);
        relayFollowing([{ u: name, following }], snapshot, true);
    }

    // Counters for window.XPosed.enrichmentStatus(), so a "nothing shows up" report can be
    // diagnosed without guessing which link in the chain broke.
    const harvestStats = {
        // Which transport X actually uses for GraphQL. If both of these stay 0 while the
        // timeline loads, our interceptors are not in the request path at all — which is a
        // completely different problem from "we see the request but can't read the body".
        graphqlFetches: 0,
        graphqlXhrs: 0,
        // Which tap succeeded in reading a body.
        jsonTaps: 0,
        fetchTaps: 0,
        xhrTaps: 0,
        responses: 0,
        usersEmitted: 0,
        // Inline scripts of this page that held X's responses (see watchEmbeddedData).
        embeddedScripts: 0,
        lastUrl: null
    };

    window.addEventListener(EVENT_SET_ENRICHMENT, event => {
        const wasEnabled = enrichmentEnabled;
        try {
            enrichmentEnabled = JSON.parse(event.detail || '{}').enabled === true;
        } catch {
            enrichmentEnabled = false;
        }
        if (!enrichmentEnabled) recentlyEmitted.clear();
        else if (!wasEnabled) replayEmbedded({ profiles: true });
    });

    let headersCaptured = false;
    let capturedHeaders = null;
    let lookupGeneration = 0;

    function pageLookupHeaders() {
        if (capturedHeaders) return capturedHeaders;
        // Chat can restore its inbox before issuing a native API request. Use
        // the existing public API fallback with this document's own CSRF cookie.
        const token = document.cookie.split(';').map(cookie => cookie.trim()).find(cookie => cookie.startsWith('ct0='))?.slice(4);
        return generateFallbackHeaders(token);
    }

    function hasHeader(headers, name) {
        if (headers instanceof Headers) return headers.has(name);
        const wanted = name.toLowerCase();
        return Object.keys(headers || {}).some(key => key.toLowerCase() === wanted);
    }

    /**
     * Send captured headers to content script
     */
    function sendHeaders(headers) {
        if (headersCaptured) return;
        
        if (!hasHeader(headers, 'authorization') || !hasHeader(headers, 'x-csrf-token')) {
            return;
        }

        headersCaptured = true;

        // Convert Headers object to plain object if needed
        const headerObj = headers instanceof Headers 
            ? Object.fromEntries(headers.entries()) 
            : { ...headers };
        capturedHeaders = headerObj;

        // Dispatch custom event for content script
        window.dispatchEvent(new CustomEvent(EVENT_HEADERS_CAPTURED, {
            detail: JSON.stringify({ headers: headerObj })
        }));

        debugLog('✅ X-Posed: API headers captured');
    }

    window.addEventListener(EVENT_RESET_HEADERS, () => {
        lookupGeneration++;
        lookupMisses.clear();
        headersCaptured = false;
        capturedHeaders = null;
        debugLog('🔄 X-Posed: Headers reset - waiting for next API request');
    });

    window.addEventListener(EVENT_FETCH_USER_INFO, async event => {
        let request = {};
        try {
            request = JSON.parse(event.detail || '{}');
        } catch {
            request = {};
        }

        const { id, screenName } = request;

        try {
            if (!id || !screenName || !pageLookupHeaders()) {
                throw Object.assign(new Error('No captured page headers available'), { code: 'NO_HEADERS' });
            }

            if (typeof screenName !== 'string' || !/^[a-zA-Z0-9_]{1,15}(?![\s\S])/.test(screenName)) {
                throw Object.assign(new Error('Invalid account handle'), { code: 'NOT_FOUND' });
            }
            const viewer = readFollowingViewer();
            const generation = lookupGeneration;
            if (request.viewer && request.viewer !== viewer) {
                throw Object.assign(new Error('Account changed before lookup'), { code: 'CANCELLED' });
            }
            const miss = lookupMisses.get(viewer, screenName);
            if (miss) throw Object.assign(new Error('Account lookup deferred'), miss);
            const fullMetadata = request.fullMetadata === true;
            const key = `${viewer || ''}:${generation}:${screenName.toLowerCase()}:${fullMetadata ? 'full' : 'basic'}`;
            if (!pendingLookups.has(key)) {
                const pending = lookupQueue.add(async signal => {
                    if (lookupGeneration !== generation || readFollowingViewer() !== viewer) {
                        throw Object.assign(new Error('Account changed before lookup'), { code: 'CANCELLED' });
                    }
                    const headers = pageLookupHeaders();
                    if (!headers) {
                        throw Object.assign(new Error('No captured page headers available'), { code: 'NO_HEADERS' });
                    }
                    const variables = encodeURIComponent(JSON.stringify({ screenName }));
                    const url = `/i/api/graphql/${ABOUT_QUERY_ID}/AboutAccountQuery?variables=${variables}`;
                    const response = await fetch(url, {
                        headers: { ...headers, 'accept-language': 'en-US,en;q=0.9' },
                        method: 'GET', credentials: 'include', signal
                    });
                    if (response.status === 429) {
                        lookupQueue.setRateLimit(readRateLimitReset(response.headers));
                        throw lookupQueue.rateLimitError();
                    }
                    if (response.status === 401 || response.status === 403) {
                        headersCaptured = false;
                        capturedHeaders = null;
                        throw Object.assign(new Error('Authentication failed'), { code: 'UNAUTHORIZED' });
                    }
                    if (!response.ok) {
                        throw Object.assign(new Error(`Page API error: ${response.status}`), {
                            code: response.status === 404 ? 'NOT_FOUND' : 'NETWORK_ERROR'
                        });
                    }
                    const body = await response.json();
                    if (lookupGeneration !== generation || readFollowingViewer() !== viewer) {
                        throw Object.assign(new Error('Account changed during lookup'), { code: 'CANCELLED' });
                    }
                    return parseAccountResponse(body, screenName, { fullMetadata });
                }).catch(error => {
                    if (lookupGeneration !== generation || readFollowingViewer() !== viewer) {
                        throw Object.assign(new Error('Account changed during lookup'), { code: 'CANCELLED' });
                    }
                    if (error instanceof SyntaxError) error.code = 'PARSE_ERROR';
                    const failure = lookupMisses.record(viewer, screenName, error);
                    if (failure) error.retryAfter = failure.retryAfter;
                    throw error;
                }).finally(() => { pendingLookups.delete(key); });
                pendingLookups.set(key, pending);
            }
            const data = await pendingLookups.get(key);

            window.dispatchEvent(new CustomEvent(EVENT_FETCH_USER_INFO_RESULT, {
                detail: JSON.stringify({
                    id,
                    success: true,
                    data
                })
            }));
        } catch (error) {
            window.dispatchEvent(new CustomEvent(EVENT_FETCH_USER_INFO_RESULT, {
                detail: JSON.stringify({
                    id, success: false, error: error?.message || String(error),
                    code: error?.code || 'NETWORK_ERROR', retryAfter: error?.retryAfter || null
                })
            }));
        }
    });

    /**
     * Safe error logger - only logs in debug scenarios, never throws
     * @param {string} context - Where the error occurred
     * @param {Error} error - The error object
     */
    function logError(context, error) {
        // In production, we don't want to spam the console
        // But during development, this helps debugging
        if (window.XPosedDebug) {
            console.debug('X-Posed page script error:', context, error?.message || error);
        }
    }

    /**
     * Walk a parsed X GraphQL response for embedded `User` objects and relay what we find.
     *
     * Iterative rather than recursive: these payloads nest deeply enough (tweet → quoted
     * tweet → retweeted status → card → user refs) that recursion is a real stack risk. The
     * visited set stops the same object being re-walked — X repeats the same user many times
     * per response — and the node cap is a backstop so a pathological payload can't pin the
     * main thread.
     */
    function harvestProfiles(data, followingSnapshot = null) {
        const collectFollowing = isCurrentFollowingRequest(followingSnapshot);
        if ((!enrichmentEnabled && !collectFollowing) || !data || typeof data !== 'object') return;

        const found = new Map();
        const relationships = new Map();
        const visited = new Set();
        const stack = [data];
        let nodes = 0;
        const maxNodes = enrichmentEnabled ? PROFILE_LIMITS.MAX_WALK_NODES : FOLLOWING_LIMITS.MAX_WALK_NODES;

        while (stack.length > 0) {
            if (++nodes > maxNodes) break;

            const node = stack.pop();
            if (!node || typeof node !== 'object') continue;
            if (visited.has(node)) continue;
            visited.add(node);

            if (node.__typename === 'User') {
                const name = node.core?.screen_name;
                if (enrichmentEnabled && isProfileUsername(name) &&
                    (found.size < PROFILE_LIMITS.MAX_USERS_PER_RESPONSE || found.has(name.toLowerCase()))) {
                    const projected = projectProfileUser(node);
                    if (projected) {
                        // Multiple representations may each provide different fields.
                        // Missing fields must not overwrite earlier known values.
                        found.set(projected.u, mergeProjectedProfile(found.get(projected.u), projected));
                    }
                }
                if (collectFollowing) {
                    const relationship = projectFollowingUser(node);
                    if (relationship && (relationships.size < FOLLOWING_LIMITS.MAX_USERS_PER_RESPONSE || relationships.has(relationship.u))) {
                        if (relationships.get(relationship.u)?.following !== false) relationships.set(relationship.u, relationship);
                    }
                }
                // Deliberately no `continue`: a User can contain further nested results.
            }

            if (Array.isArray(node)) {
                const limit = Math.min(node.length, maxNodes - nodes - stack.length);
                for (let i = 0; i < limit; i++) stack.push(node[i]);
            } else {
                for (const key in node) {
                    if (nodes + stack.length >= maxNodes) break;
                    if (Object.hasOwn(node, key)) stack.push(node[key]);
                }
            }
        }

        if (collectFollowing) relayFollowing([...relationships.values()], followingSnapshot);
        if (!enrichmentEnabled) return;
        harvestStats.responses++;
        const now = Date.now();
        const pending = [];
        for (const patch of found.values()) {
            const previous = recentlyEmitted.get(patch.u);
            const record = mergeProjectedProfile(previous?.record, patch);
            const signature = profileSignature(record);
            const emit = !previous || signature !== previous.signature ||
                now - previous.emittedAt >= PROFILE_LIMITS.EMIT_TTL_MS;
            recentlyEmitted.delete(patch.u);
            recentlyEmitted.set(patch.u, {
                record, signature, emittedAt: emit ? now : previous.emittedAt
            });
            if (recentlyEmitted.size > PROFILE_LIMITS.MAX_ENTRIES) {
                recentlyEmitted.delete(recentlyEmitted.keys().next().value);
            }
            if (emit) pending.push(record);
        }

        let batch = [];
        let batchLength = '{"users":[]}'.length;
        const flush = () => {
            if (batch.length === 0) return;
            const detail = `{"users":[${batch.join(',')}]}`;
            harvestStats.usersEmitted += batch.length;
            window.dispatchEvent(new CustomEvent(EVENT_PROFILES_HARVESTED, { detail }));
            batch = [];
            batchLength = '{"users":[]}'.length;
        };
        for (const record of pending) {
            const serialized = JSON.stringify(record);
            if (serialized.length + '{"users":[]}'.length > PROFILE_LIMITS.MAX_RELAY_LENGTH) continue;
            const extraLength = serialized.length + (batch.length > 0 ? 1 : 0);
            if (batch.length >= PROFILE_LIMITS.MAX_BATCH_ENTRIES || batchLength + extraLength > PROFILE_LIMITS.MAX_RELAY_LENGTH) flush();
            batchLength += serialized.length + (batch.length > 0 ? 1 : 0);
            batch.push(serialized);
        }
        flush();
    }

    /**
     * Read X's OWN responses for the profile data it already ships with the timeline.
     *
     * Hooks Response.prototype.json rather than cloning and re-parsing: a HomeTimeline page
     * is megabytes of JSON, and parsing it a second time on every scroll is exactly how you
     * get jank. This taps the object X has already built, so the extra cost is the walk only.
     */
    // Request context follows the response object, not its URL: concurrent requests
    // to the same timeline can belong to different viewers or preference generations.
    const responseContexts = new WeakMap();

    // via is one of 'json' | 'fetch' | 'xhr' — in practice always 'xhr', see the fetch wrapper.
    function tapPayload(url, data, via, followingSnapshot = null, postRelationsSnapshot = null) {
        if (via === 'xhr') {
            harvestStats.xhrTaps++;
        } else if (via === 'json') {
            harvestStats.jsonTaps++;
        } else {
            harvestStats.fetchTaps++;
        }
        harvestStats.lastUrl = url;
        try {
            if (postRelationsSnapshot) relayPostRelations(data, postRelationsSnapshot);
        } catch (e) {
            logError('post relationship harvest', e);
        }
        try {
            if (followingSnapshot?.kind === 'mutation') {
                harvestFollowingMutation(data, followingSnapshot);
            } else {
                harvestProfiles(data, followingSnapshot);
            }
        } catch (e) {
            logError('profile harvest', e);
        }
    }

    function tapResponsePayload(response, data, via, context) {
        if (context?.tapped) return;
        if (context) context.tapped = true;
        const url = response.url || '';
        const snapshot = followingResponseMatches(context?.following, url, response.status) ? context.following : null;
        const postSnapshot = postRelationsResponseMatches(context?.postRelations, url, response.status) ? context.postRelations : null;
        if (chatResponseMatches(context?.chat, url, response.status)) relayChatIdentities(data, context.chat);
        // Never route a rejected friendship response through the profile walker.
        if (snapshot || postSnapshot || (enrichmentEnabled && isGraphqlUrl(url))) tapPayload(url, data, via, snapshot, postSnapshot);
    }

    // Chat is never read, as with its requests (PRIVATE_OPERATION).
    const PRIVATE_PAGE = /^\/(?:messages|i\/chat)(?:\/|$)/;

    /** Follow states this page was served with. They are older than any request it makes. */
    function embeddedFollowingSnapshot() {
        if (!embedded.viewer || !hasCurrentFollowingContext() || followingContext.viewer !== embedded.viewer) return null;
        return { ...followingContext, kind: 'graphql', path: null, sequence: 0 };
    }

    /** Hand one embedded response to the readers that are on, as if X had requested it. */
    function tapEmbedded(payload, { relations = false, profiles = false, following = false } = {}) {
        try {
            if (relations && postRelationContext) relayPostRelations(payload, { ...postRelationContext });
        } catch (e) {
            logError('embedded post relationship harvest', e);
        }
        try {
            const snapshot = following ? embeddedFollowingSnapshot() : null;
            if ((profiles && enrichmentEnabled) || snapshot) harvestProfiles(payload, snapshot);
        } catch (e) {
            logError('embedded profile harvest', e);
        }
    }

    /** A reader that was just turned on also gets the responses this page came with. */
    function replayEmbedded(readers) {
        for (const payload of embedded.payloads) tapEmbedded(payload, readers);
    }

    function keepEmbeddedScript(script) {
        const text = typeof script.textContent === 'string' ? script.textContent : '';
        if (embedded.length + text.length > EMBEDDED_LIMITS.MAX_TOTAL_LENGTH) return;
        const payloads = readEmbeddedPayloads(text);
        if (!payloads.length) return;
        embedded.length += text.length;
        harvestStats.embeddedScripts++;
        for (const payload of payloads.slice(0, EMBEDDED_LIMITS.MAX_PAYLOADS - embedded.payloads.length)) {
            embedded.payloads.push(payload);
            tapEmbedded(payload, { relations: true, profiles: true, following: true });
        }
    }

    /**
     * Read this page's inline scripts as the parser adds them, until it finishes. A
     * script's text is complete once it has run, which removes X's data scripts, or once
     * the whole page is parsed. Script files and chat pages are never read.
     */
    function watchEmbeddedData() {
        if (typeof MutationObserver !== 'function' || typeof document.addEventListener !== 'function' ||
            document.readyState !== 'loading' || PRIVATE_PAGE.test(location.pathname)) return;
        const pending = new Set();
        const handle = records => {
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeName === 'SCRIPT' && !node.src) pending.add(node);
                }
                for (const node of record.removedNodes) {
                    if (pending.delete(node)) keepEmbeddedScript(node);
                }
            }
        };
        const observer = new MutationObserver(records => {
            try {
                handle(records);
            } catch (e) {
                logError('embedded data', e);
            }
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', () => {
            const records = observer.takeRecords();
            observer.disconnect();
            try {
                handle(records);
                for (const node of pending) keepEmbeddedScript(node);
            } catch (e) {
                logError('embedded data', e);
            }
            pending.clear();
        }, { once: true });
    }
    watchEmbeddedData();

    const originalResponseJson = Response.prototype.json;
    Response.prototype.json = function () {
        const promise = originalResponseJson.apply(this, arguments);
        try {
            const url = this.url || '';
            const context = responseContexts.get(this);
            if ((enrichmentEnabled && isGraphqlUrl(url)) ||
                followingResponseMatches(context?.following, url, this.status) ||
                postRelationsResponseMatches(context?.postRelations, url, this.status) ||
                chatResponseMatches(context?.chat, url, this.status)) {
                promise
                    .then(data => tapResponsePayload(this, data, 'json', context))
                    // X owns the real error handling for this response; we must not turn our
                    // tap into an unhandled rejection.
                    .catch(() => {});
            }
        } catch (e) {
            logError('response tap', e);
        }
        return promise;
    };

    /**
     * Intercept Fetch API
     */
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
        let isGraphql = false;
        let followingSnapshot = null;
        let postRelationsSnapshot = null;
        let chatSnapshot = null;
        try {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
            isGraphql = isGraphqlUrl(url);
            followingSnapshot = snapshotFollowingRequest(url, init?.method || input?.method || 'GET');
            postRelationsSnapshot = snapshotPostRelationsRequest(url, init?.method || input?.method || 'GET');
            chatSnapshot = snapshotChatRequest(url, init?.method || input?.method || 'GET');

            if (isGraphql) {
                harvestStats.graphqlFetches++;
                // A Request object carries its own headers when init has none.
                const headers = init?.headers ?? input?.headers;
                if (headers) sendHeaders(headers);
            } else if (chatSnapshot) {
                // A direct Chat visit may not have made a legacy GraphQL call.
                // Reuse only this observed public-user request's normal credentials.
                const headers = init?.headers ?? input?.headers;
                if (headers) sendHeaders(headers);
            }
        } catch (e) {
            // Log errors in debug mode for troubleshooting
            logError('fetch intercept', e);
        }

        const result = originalFetch.apply(this, arguments);

        // Profile-harvest fallback. MEASURED: X delivers GraphQL over XHR, not fetch — this
        // path and the Response.prototype.json tap have both recorded zero hits against a
        // real timeline, and the XHR handler below is what actually does the work. Kept only
        // as insurance in case X switches transports.
        //
        // Gated on the REQUEST url so the common case (every non-GraphQL fetch X makes, of
        // which there are many) doesn't pay for an extra promise link it can never use.
        try {
            if ((!enrichmentEnabled || !isGraphql) && !followingSnapshot && !postRelationsSnapshot && !chatSnapshot) return result;

            return result.then(response => {
                try {
                    const context = { following: followingSnapshot, postRelations: postRelationsSnapshot, chat: chatSnapshot, tapped: false };
                    responseContexts.set(response, context);
                    if ((!enrichmentEnabled || !isGraphql) &&
                        !followingResponseMatches(followingSnapshot, response.url, response.status) &&
                        !postRelationsResponseMatches(postRelationsSnapshot, response.url, response.status) &&
                        !chatResponseMatches(chatSnapshot, response.url, response.status)) return response;
                    const clone = response.clone();
                    // One tick, so the .json() tap gets first refusal on this response.
                    Promise.resolve().then(() => {
                        if (context.tapped || ((!enrichmentEnabled || !isGraphql) &&
                            !followingResponseMatches(followingSnapshot, response.url, response.status) &&
                            !postRelationsResponseMatches(postRelationsSnapshot, response.url, response.status) &&
                            !chatResponseMatches(chatSnapshot, response.url, response.status))) return;
                        // Use the original reader so the fallback cannot tap itself.
                        originalResponseJson.call(clone).then(data => {
                            tapResponsePayload(response, data, 'fetch', context);
                        }).catch(() => {});
                    });
                } catch (e) {
                    logError('fetch harvest', e);
                }
                return response;
            });
        } catch (e) {
            logError('fetch harvest wrap', e);
            return result;
        }
    };

    /**
     * Intercept XMLHttpRequest
     */
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const xhrRequests = new WeakMap();

    XMLHttpRequest.prototype.open = function(method, url) {
        try {
            this._xPosedUrl = url;
            this._xPosedMethod = method;
            this._xPosedHeaders = {};
            xhrRequests.delete(this);
        } catch (e) {
            logError('XHR open', e);
        }
        return originalXHROpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        try {
            if (this._xPosedHeaders) {
                this._xPosedHeaders[name] = value;
            }
        } catch (e) {
            logError('XHR setRequestHeader', e);
        }
        return originalXHRSetHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function() {
        try {
            const requestUrl = this._xPosedUrl;
            const isGraphql = isGraphqlUrl(requestUrl);
            const followingSnapshot = snapshotFollowingRequest(requestUrl, this._xPosedMethod);
            const postRelationsSnapshot = snapshotPostRelationsRequest(requestUrl, this._xPosedMethod);
            const chatSnapshot = snapshotChatRequest(requestUrl, this._xPosedMethod || 'GET');
            if (isGraphql) {
                harvestStats.graphqlXhrs++;
                if (this._xPosedHeaders) sendHeaders(this._xPosedHeaders);
            } else if (chatSnapshot && this._xPosedHeaders) {
                sendHeaders(this._xPosedHeaders);
            }

            // One listener per request, also removed on errors/aborts. Reused XHRs
            // cannot inherit an old viewer context or replay a previous response.
            if ((enrichmentEnabled && isGraphql) || followingSnapshot || postRelationsSnapshot || chatSnapshot) {
                const request = { following: followingSnapshot, postRelations: postRelationsSnapshot, chat: chatSnapshot };
                xhrRequests.set(this, request);
                this.addEventListener('loadend', function () {
                    try {
                        if (xhrRequests.get(this) !== request) return;
                        const snapshot = followingResponseMatches(followingSnapshot, this.responseURL, this.status) ? followingSnapshot : null;
                        const postSnapshot = postRelationsResponseMatches(postRelationsSnapshot, this.responseURL, this.status) ? postRelationsSnapshot : null;
                        const chat = chatResponseMatches(chatSnapshot, this.responseURL, this.status) ? chatSnapshot : null;
                        if ((!enrichmentEnabled || !isGraphql) && !snapshot && !postSnapshot && !chat) return;
                        const type = this.responseType;
                        // JSON is already parsed; ignore blobs and cap relationship-only
                        // text parsing so a large response cannot pin the main thread.
                        const started = performance.now();
                        let data = null;
                        if (type === 'json') data = this.response;
                        else if (!type || type === 'text') {
                            if ((!enrichmentEnabled || chat) && this.responseText.length > 8 * 1024 * 1024) return;
                            data = JSON.parse(this.responseText);
                        } else return;
                        if (!data) return;

                        if (chat) relayChatIdentities(data, chat);
                        if ((enrichmentEnabled && isGraphql) || snapshot || postSnapshot) {
                            tapPayload(requestUrl, data, 'xhr', snapshot, postSnapshot);
                            harvestStats.xhrResponseType = type || '(default)';
                            harvestStats.lastHarvestMs = Math.round(performance.now() - started);
                        }
                    } catch (e) {
                        logError('xhr harvest', e);
                    }
                }, { once: true });
            }
        } catch (e) {
            logError('XHR send', e);
        }
        return originalXHRSend.apply(this, arguments);
    };

    /**
     * Expose public API for debugging
     * NOTE: Version strings are replaced at build time by rollup.config.js
     * to ensure consistency with constants.js
     */
    window.XPosed = {
        // This placeholder is replaced at build time via @rollup/plugin-replace
        // (rollup.config.js maps __BUILD_VERSION__ -> package.json version),
        // matching how constants.js sources VERSION.
        version: '__BUILD_VERSION__',
        
        // Check if headers are captured
        hasHeaders: () => headersCaptured,
        
        // Force re-capture of headers (useful for debugging)
        resetHeaders: () => {
            window.dispatchEvent(new CustomEvent(EVENT_RESET_HEADERS));
        },
        
        // Enable debug mode for error logging
        enableDebug: () => {
            window.XPosedDebug = true;
            console.log('🔍 X-Posed: Debug mode enabled');
        },
        
        // Disable debug mode
        disableDebug: () => {
            window.XPosedDebug = false;
            console.log('🔍 X-Posed: Debug mode disabled');
        },
        
        // Why is nothing showing up? Reports every link in the harvest chain at once.
        enrichmentStatus: () => ({
            enabled: enrichmentEnabled,
            hooked: Response.prototype.json !== originalResponseJson,
            ...harvestStats,
            embeddedPayloads: embedded.payloads.length,
            recentlyEmitted: recentlyEmitted.size
        }),

        // Debug info
        debug: () => {
            console.log('X-Posed Debug Info:', {
                version: '__BUILD_VERSION__',
                headersCaptured,
                injected: true,
                debugMode: !!window.XPosedDebug
            });
        }
    };

    // Tell the content script we're listening. The enrichment setting is pushed in
    // response — dispatching it blindly at injection time would race this script's own
    // load and the first setting would be lost.
    window.dispatchEvent(new CustomEvent('x-posed-page-ready'));

    debugLog('🚀 X-Posed: Page script loaded');
})();
