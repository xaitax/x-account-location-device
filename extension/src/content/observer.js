/**
 * Observer Module
 * Handles DOM observation, user processing, and caching
 */

import { SELECTORS, CSS_CLASSES, MESSAGE_TYPES, TIMING, GOVERNMENT_LABEL, observedAccountId, normalizeAccountId } from '../shared/constants.js';
import { extractUsername, findInsertionPoint, getLoggedInUsername, getDeviceCountry } from '../shared/utils.js';
import { createBadge, findUserCellInsertionPoint, showRateLimitToast } from './ui.js';
import { hasNewerObservation } from '../shared/account-metadata.js';
import { HandleCache } from '../shared/lru-cache.js';
import { getProfile } from './profile-cache.js';
import { isFollowing } from './following-cache.js';
import { isFocalTweet, ownPostId, quotedPostId, QUOTE_CARD_SELECTOR, quoteCardOf } from './post-identity.js';
import { hasGovernmentBadge, hasVerifiedBadge } from './verified-badge.js';
import { getAccountVerification } from '../shared/account-verification.js';
import { appendPostReasons, blocksLanguage, hidesLocationWarning, matchedCountryAction, resolveAuthorReasons } from './filter-engine.js';
import { createRelatedPostController, isFilteringPage, isInPostScope } from './related-posts.js';
import { rememberPostRelation } from './post-relations-cache.js';
import { extractDisplayName, extractUsernameFromUserCell, getAccountTypeTokens, isInsideQuoteTweet } from './author-dom.js';
import { COMBINED_USER_SELECTOR, watchTimeline } from './timeline-mutations.js';
import { XP_ROLE, keepBadgeRoom, markXWebRoles } from '../shared/x-layout.js';
import { countDisplayNameDigits } from '../shared/account-counts.js';
import { defaultBlockingMode } from '../shared/blocking-modes.js';

import { LookupQueue, VisibilityQueue, lookupRetryAt } from './timeline-scheduler.js';
import {
    applyBlockState, releaseQuoteCard, resetQuoteCards, revealQuote, tweetCells,
    syncCollapsedPost, toggleCollapsedPost, resetCollapsedPosts,
    BLOCK_REASON_LABELS, filterStatisticsReporter, setFilterStatisticsReporter
} from './post-presentation.js';

export { setFilterStatisticsReporter };
let displayNameCounts = new WeakMap();
/**
 * Resolve the country used for the flag, the xCountry dataset, and country/region
 * blocking. When the "flag from device" option is on (issue #17) and the device
 * source string carries a country, that country wins; otherwise we use the
 * account location. Web/unknown device sources have no country, so we fall back
 * to location. Returns null when neither is known.
 * @param {{location?: string, device?: string}|null|undefined} info
 * @param {boolean} flagFromDevice
 * @returns {string|null}
 */
export function effectiveCountry(info, flagFromDevice) {
    if (flagFromDevice && info?.device) {
        const deviceCountry = getDeviceCountry(info.device);
        if (deviceCountry) return deviceCountry;
    }
    return info?.location || null;
}

/** The reader and Always Show accounts are exempt from every filter. */
function isAuthorExempt(screenName, allowedUsers, settings, loggedInUser = getLoggedInUsername()) {
    const author = screenName?.toLowerCase();
    return !!author && (author === loggedInUser?.toLowerCase() || allowedUsers?.has(author) === true ||
        (settings?.alwaysShowFollowing === true && isFollowing(author)));
}

/** Only the curated List feed overrides Hide; discovery, members and post pages do not. */
function matchingPostMode(settings, pathname = globalThis.location?.pathname, override = null) {
    if (settings.highlightInLists === true && /^\/i\/lists\/[1-9]\d*\/?$/.test(pathname)) return 'highlight';
    return override || defaultBlockingMode(settings);
}

/** Assemble the same author verdict for first resolution and live filter updates. */
function resolveAuthorBlockState(element, screenName, info, filters, tweet, isUserCell,
    loggedInUser = getLoggedInUsername()) {
    const { blockedTags, allowedUsers, settings } = filters;
    const isExempt = !isInPostScope(tweet, settings) || isAuthorExempt(screenName, allowedUsers, settings, loggedInUser);
    const isQuote = isInsideQuoteTweet(element, tweet);
    const profile = getProfile(screenName);
    const displayName = (!isExempt && blockedTags?.size) || settings.minDisplayNameDigits > 0
        ? extractDisplayName(element, false, screenName) : undefined;
    if (settings.minDisplayNameDigits > 0) displayNameCounts.set(element, countDisplayNameDigits(displayName));
    const reasons = isExempt ? [] : resolveAuthorReasons({
        screenName, info, profile, displayName,
        accountId: observedAccountId(info, profile),
        location: element.dataset.xCountry,
        isVerified: () => hasVerifiedBadge(element),
        isGovernment: () => hasGovernmentBadge(element),
        labelTokens: () => getAccountTypeTokens(element, tweet)
    }, filters);
    const isVpnHidden = !isQuote && !isExempt && hidesLocationWarning(info, settings);
    const action = matchedCountryAction(settings, reasons, element.dataset.xCountry, isVpnHidden);
    return {
        isListBlocked: reasons.length > 0,
        isVpnHidden,
        mode: matchingPostMode(settings, globalThis.location?.pathname, action),
        isQuote,
        isExempt,
        neverHide: isUserCell,
        reasons
    };
}

/**
 * Apply resolved user info to an element: write the data-* attributes, run the
 * blocked-country/region/tag + VPN handling, and create the badge. This is the single
 * source of truth shared by all three processElement resolution paths (local-cache
 * hit, in-flight resolved, fresh API response) so they behave identically.
 * @param {HTMLElement} element
 * @param {string} screenName
 * @param {{location?: string, device?: string, locationAccurate?: boolean}|null} info
 * @param {Object} filters - profile rules and settings, shared across rows
 * @param {Object} opts - context local to this row
 * @param {boolean} opts.isUserCell
 * @param {HTMLElement|null} opts.tweet - the already-resolved tweet article
 * @param {Function} [opts.debug]
 * @param {string|null} [opts.csrfToken]
 */
function applyInfoToElement(element, screenName, info, filters, { isUserCell, tweet, debug, csrfToken }) {
    const { settings } = filters;

    const effCountry = effectiveCountry(info, settings.flagFromDevice);
    element.dataset.xCountry = effCountry || '';

    const { hide } = applyBlockState(element, tweet,
        resolveAuthorBlockState(element, screenName, info, filters, tweet, isUserCell));

    // New local facts can also change a reply/quote elsewhere in the timeline.
    if (settings.hideRelatedPosts === true && isFilteringPage(settings)) updateBlockedTweets(filters);

    if (hide) return; // hidden row → don't build a badge

    if (info?.location || info?.device) {
        try {
            const presentation = extractDisplayName(element, true);
            createBadge(element, screenName, info, isUserCell, settings, debug, csrfToken, effCountry,
                presentation?.text || '', presentation);
        } catch (badgeError) {
            if (debug) debug(`Badge creation error for @${screenName}: ${badgeError.message}`);
        }
    }
}

// ============================================
// VALIDATION
// ============================================

/**
 * Validate a Twitter/X screen name
 * Valid screen names: 1-15 chars, alphanumeric + underscore only
 * @param {string} screenName - The screen name to validate
 * @returns {boolean} - True if valid
 */
function isValidScreenName(screenName) {
    if (!screenName || typeof screenName !== 'string') return false;
    return /^[a-zA-Z0-9_]{1,15}$/.test(screenName);
}

/**
 * Read the language X assigned to the MAIN tweet's text (issue #25). X tags every
 * text tweet with its own ML-detected BCP-47 language on the tweetText node
 * (`<div data-testid="tweetText" lang="ja">`). We use the FIRST tweetText that is
 * NOT inside a quoted-tweet card, so a quote's language can't stand in for the
 * author's own post. Returns the lowercase language tag,
 * or null when the main tweet has no text (media/link/emoji-only rows have no
 * tweetText, or carry lang="und").
 * @param {HTMLElement} tweet - the article element
 * @returns {string|null}
 */
function getMainTweetLanguage(tweet) {
    const texts = tweet.querySelectorAll(SELECTORS.TWEET_TEXT);
    for (const node of texts) {
        if (!isInsideQuoteTweet(node, tweet)) {
            const lang = node.getAttribute('lang');
            if (!lang) return null;
            return lang.toLowerCase();
        }
    }
    return null;
}

/**
 * Screen name (lowercase) of a tweet's MAIN author — the first processed username
 * element that isn't inside a quoted-tweet card. Used to apply the per-author
 * allowlist to per-tweet (language) blocking. Returns '' when unknown/unprocessed.
 * @param {HTMLElement} tweet - the article element
 * @returns {string}
 */
function getMainAuthorScreenName(tweet) {
    const els = tweet.querySelectorAll(`${SELECTORS.USERNAME}, [data-x-screen-name]`);
    for (const el of els) {
        if (el.closest(SELECTORS.TWEET) === tweet && !isInsideQuoteTweet(el, tweet)) {
            const author = el.dataset.xScreenName || extractUsername(el);
            if (isValidScreenName(author)) return author.toLowerCase();
        }
    }
    return '';
}

/**
 * Is the main author the reader or an Always Show account? Use the same exemption
 * for language and per-author rules so the reader's own posts cannot be hidden.
 * @param {HTMLElement} tweet
 * @param {Set<string>} allowedUsers - lowercase allowlisted handles
 * @returns {boolean}
 */
function isMainAuthorExempt(tweet, allowedUsers, settings) {
    return isAuthorExempt(getMainAuthorScreenName(tweet), allowedUsers, settings);
}

function knownAuthorInfo(screenName) {
    return userInfoCache.peek(screenName) || null;
}

function relatedVerdict(reasons, location) {
    return {
        reasons, location,
        labels: reasons.map(reason => {
            const label = BLOCK_REASON_LABELS[reason] || reason;
            return (reason === 'country' || reason === 'region') && location ? `${label}: ${location}` : label;
        })
    };
}

/** Re-evaluate observed parent facts against current rules, never historical statistics. */
function knownPostVerdict(record, filters) {
    const screenName = record.author;
    const { settings, allowedUsers } = filters;
    if (screenName && isAuthorExempt(screenName, allowedUsers, settings)) return relatedVerdict([]);
    const info = knownAuthorInfo(screenName);
    const location = effectiveCountry(info, settings.flagFromDevice);
    const reasons = resolveAuthorReasons({
        screenName, info, location,
        accountId: normalizeAccountId(record.authorId),
        displayName: record.displayName,
        profile: getProfile(screenName),
        isVerified: () => typeof record.verified === 'boolean'
            ? record.verified : getAccountVerification(info?.meta) !== null,
        isGovernment: () => record.accountLabels?.includes(GOVERNMENT_LABEL),
        labelTokens: () => record.accountLabels
    }, filters);
    appendPostReasons(reasons, info, record.language, filters);
    return relatedVerdict(reasons, location);
}

function ownTextLanguage(scope, article, card = null) {
    for (const text of scope.querySelectorAll(SELECTORS.TWEET_TEXT)) {
        if (text.closest(SELECTORS.TWEET) !== article || quoteCardOf(text, article) !== card) continue;
        return text.getAttribute('lang')?.toLowerCase();
    }
    return undefined;
}

function renderedPostRecord(element, article) {
    const card = quoteCardOf(element, article);
    const id = card ? quotedPostId(card) : ownPostId(article);
    if (!id) return null;
    const author = element.dataset.xScreenName || extractUsername(element);
    if (!isValidScreenName(author)) return null;
    const labels = [...(getAccountTypeTokens(element, article) || [])];
    if (hasGovernmentBadge(element)) labels.push(GOVERNMENT_LABEL);
    const record = {
        id, author, displayName: extractDisplayName(element, false, author),
        accountLabels: labels.slice(0, 8),
        verified: hasVerifiedBadge(element),
        language: ownTextLanguage(card || article, article, card)
    };
    // Only a quote's own timestamp establishes this edge. Media/text links and
    // descendant quotes must not stand in for the direct quoted post.
    const directQuotes = Array.from((card || article).querySelectorAll(QUOTE_CARD_SELECTOR))
        .filter(quote => quote.closest(SELECTORS.TWEET) === article && quoteCardOf(quote, article) === card);
    if (directQuotes.length === 1) {
        const quoteId = quotedPostId(directQuotes[0]);
        if (quoteId) {
            record.quoteId = quoteId;
        }
    }
    return record;
}

/** DOM quotes can be evaluated even when X does not render a quote permalink. */
function renderedQuoteVerdicts(article, filters) {
    const verdicts = [];
    for (const element of article.querySelectorAll(SELECTORS.USERNAME)) {
        const card = quoteCardOf(element, article);
        if (!card || element.closest(SELECTORS.TWEET) !== article) continue;
        const author = element.dataset.xScreenName || extractUsername(element);
        if (!isValidScreenName(author)) continue;
        const info = knownAuthorInfo(author);
        const state = resolveAuthorBlockState(element, author, info, filters, article, false);
        if (state.isExempt) continue;
        const { reasons } = state;
        const language = filters.blockedLanguages?.size ? ownTextLanguage(card, article, card) : undefined;
        appendPostReasons(reasons, info, language, filters);
        if (reasons.length) {
            verdicts.push(relatedVerdict(reasons,
                effectiveCountry(info, filters.settings.flagFromDevice) || element.dataset.xCountry));
        }
    }
    return verdicts;
}

const relatedPosts = createRelatedPostController({
    getAuthorVerdict: knownPostVerdict,
    getQuoteVerdicts: renderedQuoteVerdicts,
    getMainAuthor: getMainAuthorScreenName,
    isExempt: (article, filters) => !isInPostScope(article, filters.settings) || isFocalTweet(article) ||
        isMainAuthorExempt(article, filters.allowedUsers, filters.settings),
    onChange: article => {
        tweetCells.sync(article);
        filterStatisticsReporter?.schedule(article);
    }
});

function syncRelatedPosts(filters, articles) {
    if (filters.settings.hideRelatedPosts !== true || !isFilteringPage(filters.settings)) {
        relatedPosts.reset();
        return;
    }
    // Observe all current rows before resolving children; parent DOM order must not matter.
    for (const article of articles) {
        for (const element of article.querySelectorAll(SELECTORS.USERNAME)) {
            if (element.closest(SELECTORS.TWEET) !== article) continue;
            const record = renderedPostRecord(element, article);
            if (record) rememberPostRelation(record);
        }
    }
    for (const article of articles) relatedPosts.sync(article, filters);
}

/**
 * Mark (or unmark) a tweet article for language blocking. Uses a SEPARATE
 * article-level marker (data-x-lang-block) from the per-author data-x-block, so
 * the two filters compose in CSS instead of clobbering each other's state. The
 * marker honors the hide-vs-highlight preference; 'und' (undetermined —
 * emoji/link-only) is never blocked, and exempt authors are never blocked.
 * @param {HTMLElement|null} tweet - the article element
 * @param {Set<string>} blockedLanguages - lowercase primary subtags
 * @param {Object} settings
 * @param {Set<string>} [allowedUsers] - lowercase "always show" handles
 */
function applyLanguageBlock(tweet, blockedLanguages, settings, allowedUsers) {
    if (!tweet) return;

    const blocked = blockedLanguages?.size && isInPostScope(tweet, settings) && !isMainAuthorExempt(tweet, allowedUsers, settings) &&
        blocksLanguage(getMainTweetLanguage(tweet), blockedLanguages);

    if (blocked) {
        tweet.dataset.xLangBlock = isFocalTweet(tweet) ||
            tweet.dataset.xRelatedBlock === 'shown'
            ? 'highlight' : matchingPostMode(settings);
    } else if (tweet.dataset.xLangBlock) {
        delete tweet.dataset.xLangBlock;
    }
    syncCollapsedPost(tweet);
    tweetCells.sync(tweet);
    filterStatisticsReporter?.schedule(tweet);
}

export const userInfoCache = new HandleCache(1000);

let liveProcessElementSafe = null;
const visibility = new VisibilityQueue();
const lookups = new LookupQueue();

// Each processing attempt owns its row until another attempt or a settings reset
// replaces it. Network replies may arrive after X has recycled the same DOM node.
let elementProcessingTokens = new WeakMap();
let elementTweetContexts = new WeakMap();
let elementQuoteContexts = new WeakMap();
let postContexts = new WeakMap();

function hasChangedElementContext(element) {
    if (!elementTweetContexts.has(element)) return false;
    const tweet = element.closest(SELECTORS.TWEET);
    return elementTweetContexts.get(element) !== tweet ||
        elementQuoteContexts.get(element) !== isInsideQuoteTweet(element, tweet);
}

// A lookup can outlive list/allowlist changes without the row being recycled.
// Keep the latest broadcast available to delayed applies as soon as it arrives,
// including before the coalesced DOM update runs on the next animation frame.
let filterRevision = 0;
let latestFilterSnapshot = null;

function clearRetryState(element) {
    delete element.dataset.xRetryAfter;
    delete element.dataset.xRetryScreenName;
}

/** A retry belongs to the account that failed, never to a recycled row. */
function isRetryDeferred(element, currentName) {
    if (!element.dataset.xRetryAfter) return false;
    if (currentName === undefined) {
        currentName = element.matches(SELECTORS.USER_CELL)
            ? extractUsernameFromUserCell(element)
            : extractUsername(element);
    }
    if (currentName && (currentName.toLowerCase() !== element.dataset.xRetryScreenName?.toLowerCase() ||
        userInfoCache.peek(currentName))) {
        clearRetryState(element);
        return false;
    }
    return Date.now() < Number(element.dataset.xRetryAfter);
}

function deferElementRetry(element, screenName, retryAt) {
    element.dataset.xRetryAfter = String(retryAt);
    element.dataset.xRetryScreenName = screenName;
    // Keep xScreenName and local filter markers so later profile/list updates
    // remain effective. Existing scans can queue this row once its deadline passes.
    delete element.dataset.xProcessed;
}

// Reset time of the last rate limit this tab announced.
let announcedRateLimitReset = 0;

/**
 * Toast each X rate limit once per tab, not on every lookup it blocks; the popup
 * indicator keeps showing it (#87). A limit ending later than the announced one is new.
 */
function announceRateLimit(resetTime, relativeStr) {
    const reset = Number.isFinite(resetTime) ? resetTime : Date.now() + TIMING.RATE_LIMIT_TOAST_COOLDOWN_MS;
    if (reset <= announcedRateLimitReset) return;
    announcedRateLimitReset = reset;
    showRateLimitToast(relativeStr || 'a few minutes');
}

// Cleanup functions registry
const observerCleanupFunctions = [];

/**
 * Queue element for processing when visible
 */
function queueForVisibility(element, processElementSafe) {
    if (hasChangedElementContext(element)) {
        const screenName = element.matches(SELECTORS.USER_CELL)
            ? extractUsernameFromUserCell(element) : extractUsername(element);
        releaseElementMarkers(element, screenName);
    }
    if (isRetryDeferred(element)) return;
    visibility.add(element, processElementSafe);
}

// ============================================
// MUTATION OBSERVER
// ============================================

function refreshDisplayNames(elements, filters) {
    const loggedInUser = getLoggedInUsername();
    for (const author of elements) {
        if (!author.isConnected) continue;
        const screenName = author.dataset.xScreenName;
        const currentName = author.matches(SELECTORS.USER_CELL)
            ? extractUsernameFromUserCell(author) : extractUsername(author);
        if (!screenName || currentName?.toLowerCase() !== screenName.toLowerCase()) continue;
        const count = countDisplayNameDigits(extractDisplayName(author, false, screenName));
        if (displayNameCounts.has(author) && displayNameCounts.get(author) === count) continue;
        // This is a local verdict update, not a new lookup. A cached badge
        // can be restored, but a newly readable name never triggers traffic.
        if (updateAuthorBlockState(author, filters, loggedInUser) && userInfoCache.has(screenName)) {
            applyAvailableFilters(author, screenName, filters);
        }
    }
}

export function startObserver(isEnabled, processElementSafe, scanPage, debug, getFilters) {
    if (liveProcessElementSafe) return;
    liveProcessElementSafe = processElementSafe;
    visibility.start(processElementSafe);
    observerCleanupFunctions.push(watchTimeline({
        isEnabled, getFilters, scanPage,
        needsProcessing: element => !element.dataset.xProcessed || hasChangedElementContext(element),
        queue: element => queueForVisibility(element, processElementSafe),
        refreshNames: refreshDisplayNames,
        refreshContext() {
            releaseRecycledElements(debug);
            refreshPostContext(getFilters(), processElementSafe);
        }
    }));
}

/**
 * Scan the current page for username elements
 */
export function scanPage(isEnabled, processElementSafe, debug) {
    if (!isEnabled()) return;
    markXWebRoles(document);

    // Use cached combined selector for single DOM query (better performance)
    const elements = document.querySelectorAll(COMBINED_USER_SELECTOR);

    if (elements.length > 0 && debug) {
        debug(`Found ${elements.length} user elements to process`);
    }

    for (const element of elements) queueForVisibility(element, processElementSafe);
}

// ============================================
// USER ELEMENT PROCESSING
// ============================================

/**
 * Safe wrapper for processElement with error boundary
 */
export function createProcessElementSafe(processElement) {
    return function processElementSafe(element) {
        try {
            processElement(element).catch(error => {
                console.error('X-Posed: Error processing element:', error.message);
                if (element && element.dataset) {
                    element.dataset.xProcessed = 'error';
                }
            });
        } catch (error) {
            console.error('X-Posed: Sync error processing element:', error.message);
            if (element && element.dataset) {
                element.dataset.xProcessed = 'error';
            }
        }
    };
}

/**
 * Process a single username element
 */
export async function processElement(element, { getFilters, csrfToken, sendMessage, fetchUserInfoViaPage, debug, debugMode }) {
    const filters = getFilters();
    const { settings, blockedLanguages, allowedUsers } = filters;
    if (settings.enabled === false || !element.isConnected) return;
    const generation = lookups.generation;
    let lookup = null;
    const isUserCell = element.matches && element.matches(SELECTORS.USER_CELL);

    const screenName = isUserCell
        ? extractUsernameFromUserCell(element)
        : extractUsername(element);
    const isCurrentProcessing = () => generation === lookups.generation &&
        (!lookup?.cancelled || lookups.canRecover(screenName, lookup));

    if (!screenName) {
        return;
    }

    // Validate screen name to prevent injection attacks
    if (!isValidScreenName(screenName)) {
        if (debug) debug(`Invalid screen name rejected: ${screenName.substring(0, 20)}...`);
        return;
    }
    const tweet = element.closest(SELECTORS.TWEET);
    const isQuoteAtStart = isInsideQuoteTweet(element, tweet);
    const movedToAnotherTweet = hasChangedElementContext(element);
    if (isRetryDeferred(element, screenName)) return;
    clearRetryState(element);

    // Handle element recycling
    if (element.dataset.xScreenName) {
        const previousScreenName = element.dataset.xScreenName;
        if (previousScreenName === screenName && !movedToAnotherTweet) {
            // Already resolved for this user, and the outcome is terminal: a badge means a
            // visible row; data-x-block="hide" means we deliberately hid it (VPN or a list
            // block). Either way, don't reprocess on every scan — that was a per-scan busy
            // loop on badge-less hidden rows. Recovery still happens because a settings
            // change clears xProcessed (see content-script SETTINGS_UPDATED) and a
            // blocked-list change re-derives directly via runUpdateBlockedTweets.
            if (element.dataset.xProcessed &&
                (element.querySelector(`.${CSS_CLASSES.INFO_BADGE}`) || element.dataset.xBlock === 'hide')) {
                return;
            }
        } else {
            if (debug) debug(`Element recycled: @${previousScreenName} → @${screenName}`);
            releaseElementMarkers(element, screenName);
        }
    }

    element.dataset.xProcessed = 'true';
    element.dataset.xScreenName = screenName;
    const processingToken = {};
    elementProcessingTokens.set(element, processingToken);
    elementTweetContexts.set(element, tweet);
    elementQuoteContexts.set(element, isQuoteAtStart);
    const isCurrentElement = () => {
        if (!isCurrentProcessing() || !element.isConnected || elementProcessingTokens.get(element) !== processingToken ||
            element.dataset.xScreenName !== screenName || element.closest(SELECTORS.TWEET) !== tweet ||
            isInsideQuoteTweet(element, tweet) !== isQuoteAtStart) return false;
        const currentName = isUserCell ? extractUsernameFromUserCell(element) : extractUsername(element);
        return currentName?.toLowerCase() === screenName.toLowerCase();
    };

    if (debug) debug(`Processing @${screenName}`);

    // Language blocking is a per-tweet signal (X's own lang tag), independent of the
    // author lookup — apply it eagerly here, before any early return below, so
    // media/API state can't gate it. Marks the article via a separate data-x-lang-block.
    // Self and Always Show exemptions can use the screen name already set above.
    applyLanguageBlock(tweet, blockedLanguages, settings, allowedUsers);

    // In HIDE mode a language-blocked article is fully hidden by CSS, so skip the badge
    // AND the user-info lookup entirely — otherwise blocking a common language would fire
    // a lookup per hidden tweet (mirrors the blocked-tag short-circuit). xScreenName is
    // already set above, so unblocking the language re-derives the row via the article
    // pass in runUpdateBlockedTweets. HIGHLIGHT mode keeps the badge (row stays visible).
    if (tweet && tweet.dataset.xLangBlock === 'hide') {
        return;
    }

    // A filter change can arrive while this row is waiting. A newer snapshot
    // must never replace the article or user-cell identity belonging to this row.
    const row = { isUserCell, tweet, debug, csrfToken };
    const startedFilterRevision = filterRevision;
    const applyCurrentInfo = info => {
        if (!isCurrentElement()) return;
        const current = filterRevision !== startedFilterRevision && latestFilterSnapshot
            ? latestFilterSnapshot : filters;
        if (current.settings.enabled === false) return;
        applyLanguageBlock(tweet, current.blockedLanguages, current.settings, current.allowedUsers);
        applyInfoToElement(element, screenName, info, current, row);
    };

    // The language verdict above already covers this synchronous first paint.
    // Apply known facts before waiting for missing account data.
    if (!isCurrentElement()) return;
    const cached = userInfoCache.get(screenName);
    applyInfoToElement(element, screenName, cached || null, filters, row);

    // Null marks a known miss. Only undefined requires a lookup.
    if (cached !== undefined) {
        if (debug) debug(`Using local cache for @${screenName}`);
        return;
    }
    if (element.dataset.xBlock === 'hide') return;

    lookup = lookups.acquire(screenName);
    if (!lookup.finish) {
        const result = await lookup.wait;
        if (!isCurrentProcessing()) return;
        if (result?.cancelled) {
            if (isCurrentElement()) delete element.dataset.xProcessed;
            return;
        }
        applyCurrentInfo(userInfoCache.get(screenName) || null);
        if (result?.retryAt && isCurrentElement()) deferElementRetry(element, screenName, result.retryAt);
        return;
    }

    let retryAt = null;
    let shimmer = null;
    lookup.cleanup = () => {
        shimmer?.remove();
        if (lookup.cancelled && elementProcessingTokens.get(element) === processingToken) {
            delete element.dataset.xProcessed;
        }
    };
    // The deadline frees waiting rows. A late success may still serve its original
    // row, but cannot start another request, replace fresher facts or cross sessions.
    const acceptReply = reply => isCurrentProcessing() && (!lookup.cancelled ||
        (reply?.success && reply.data && isCurrentElement() && !userInfoCache.peek(screenName)));

    try {
        // Show shimmer in debug mode
        if (debugMode) {
            shimmer = document.createElement('span');
            shimmer.className = CSS_CLASSES.FLAG_SHIMMER;
            const insertionPoint = isUserCell
                ? findUserCellInsertionPoint(element, screenName)
                : findInsertionPoint(element, screenName);
            if (insertionPoint) {
                insertionPoint.target.insertBefore(shimmer, insertionPoint.ref);
                if (isUserCell && element.hasAttribute?.(XP_ROLE.USER_CELL)) keepBadgeRoom(shimmer);
            }
        }

        let response = await sendMessage({
            type: MESSAGE_TYPES.FETCH_USER_INFO,
            payload: { screenName, csrfToken }
        });
        if (!acceptReply(response)) return;

        // Issue #14: if the background can't authenticate (e.g. a Firefox container
        // cookie mismatch), retry the lookup from the PAGE context — which uses the
        // page's own correct session — then cache the result via the background.
        if (['UNAUTHORIZED', 'NO_HEADERS', 'PAGE_CONTEXT_REQUIRED'].includes(response?.code) && fetchUserInfoViaPage) {
            const pageResponse = await fetchUserInfoViaPage(screenName, { fullMetadata: response.code === 'PAGE_CONTEXT_REQUIRED' });
            if (!acceptReply(pageResponse)) return;
            // Keep the page's actual failure code too, so a rate limit or timeout
            // isn't mislabeled as the background's original authentication failure.
            if (pageResponse) {
                response = { ...pageResponse, source: 'page',
                    ...(pageResponse.success ? { data: { ...pageResponse.data, timestamp: Date.now(), fromCloud: false } } : {}) };
            }
            if (pageResponse?.success) {
                await sendMessage({
                    type: MESSAGE_TYPES.SET_CACHE,
                    payload: { screenName, data: response.data, fromPage: true }
                });
                if (!acceptReply(response)) return;
            }
        }

        if (shimmer) shimmer.remove();

        // A hovercard or Chat lookup can complete while this row is waiting.
        const latest = userInfoCache.peek(screenName);
        if (latest && (!response?.success || !response.data || hasNewerObservation(latest, response.data))) {
            applyCurrentInfo(latest);
            return;
        }
        if (!response?.success || !response.data) {
            retryAt = lookupRetryAt(response);
            if (!isCurrentElement()) return;
            applyCurrentInfo(null);
            if (retryAt) deferElementRetry(element, screenName, retryAt);
            if (response?.code === 'RATE_LIMITED') {
                const resetDate = response.retryAfter ? new Date(response.retryAfter) : null;
                let resetStr = 'unknown';
                let relativeStr = '';

                if (resetDate) {
                    resetStr = resetDate.toLocaleTimeString();
                    const now = Date.now();
                    const diffMs = resetDate.getTime() - now;

                    if (diffMs > 0) {
                        const diffMins = Math.ceil(diffMs / 60000);
                        if (diffMins >= 60) {
                            const hours = Math.floor(diffMins / 60);
                            const mins = diffMins % 60;
                            relativeStr = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
                        } else {
                            relativeStr = `${diffMins} min${diffMins > 1 ? 's' : ''}`;
                        }
                    }
                }

                console.warn(`⚠️ X-Posed: Rate limited! Resets at ${resetStr}${relativeStr ? ` (in ${relativeStr})` : ''}`);
                announceRateLimit(resetDate?.getTime(), relativeStr);
            } else if (response?.error) {
                if (debug) debug(`API error for @${screenName}: ${response.error}`);
            }

            // Issue #14: on auth failure (the in-page fetch fallback above also failed),
            // clear the processed markers so the element is retried once fresh headers
            // are captured — rather than being negative-cached for the session.
            if (['UNAUTHORIZED', 'NO_HEADERS', 'CANCELLED'].includes(response?.code)) {
                delete element.dataset.xProcessed;
                return;
            }

            if (!retryAt) userInfoCache.set(screenName, null);
            return;
        }

        const info = response.data;
        if (debug) debug(`Received data for @${screenName}:`, { location: info.location, device: info.device });

        userInfoCache.set(screenName, info);
        if (lookup.cancelled) {
            element.dataset.xProcessed = 'true';
            // Other rows stopped waiting at the deadline. Serve them from RAM.
            if (liveProcessElementSafe) {
                for (const row of document.querySelectorAll(`[data-x-screen-name="${screenName}" i]`)) {
                    if (row !== element && !row.dataset.xProcessed && row.matches(COMBINED_USER_SELECTOR)) {
                        queueForVisibility(row, liveProcessElementSafe);
                    }
                }
            }
        }
        applyCurrentInfo(info);
    } catch (error) {
        if (lookup.cancelled || !isCurrentProcessing()) return;
        // Issue #16: a thrown error (e.g. messaging/network blip) is transient, so we
        // do NOT negative-cache it — the user is retried on a later scan rather than
        // being blanked for the session.
        applyCurrentInfo(null);
        retryAt = lookupRetryAt({ code: 'NETWORK_ERROR' });
        if (isCurrentElement()) deferElementRetry(element, screenName, retryAt);
        if (debug) debug(`Processing error for @${screenName}: ${error?.message || error}`);
    } finally {
        lookup.finish({ retryAt }); // Waiting rows inherit the same retry deadline.
    }
}

// ============================================
// BLOCKED TWEETS UPDATE
// ============================================

function applyAvailableFilters(element, screenName, filters) {
    if (filters.settings?.enabled === false) return;
    const tweet = element.closest(SELECTORS.TWEET);
    const isUserCell = element.matches(SELECTORS.USER_CELL);
    element.dataset.xScreenName = screenName;
    applyLanguageBlock(tweet, filters.blockedLanguages, filters.settings, filters.allowedUsers);
    applyInfoToElement(element, screenName, userInfoCache.get(screenName) || null, filters, { tweet, isUserCell });
}

/**
 * Release rendered rows for a settings rescan, including collapsed quotes whose
 * children otherwise never intersect the viewport. Invalidate outstanding applies
 * at the same time so replies from the previous settings cannot restore old state.
 * Explicitly revealed quotes remain revealed until their element is recycled.
 */
export function resetProcessedElements(filters, accountChanged = false) {
    if (accountChanged || filters?.settings.enabled === false) lookups.clear();
    tweetCells.reset();
    // An already-scheduled pass must not restore the presentation being cleared.
    if (pendingBlockedTweetsUpdate !== null) cancelAnimationFrame(pendingBlockedTweetsUpdate);
    pendingBlockedTweetsUpdate = null;
    pendingBlockedTweetsArgs = null;
    pendingBlockedUsers = null;
    latestFilterSnapshot = filters || null;
    filterRevision++;
    const retryRows = Array.from(document.querySelectorAll('[data-x-retry-after]'));
    if (accountChanged) retryRows.forEach(clearRetryState);
    document.querySelectorAll(`.${CSS_CLASSES.INFO_BADGE}`).forEach(el => el.remove());
    document.querySelectorAll('[data-x-processed], [data-x-screen-name]').forEach(el => {
        elementProcessingTokens.delete(el);
        delete el.dataset.xProcessed;
        delete el.dataset.xScreenName;
    });
    document.querySelectorAll('.x-tweet-blocked, .x-tweet-vpn-blocked, .x-tweet-highlighted')
        .forEach(el => el.classList.remove('x-tweet-blocked', 'x-tweet-vpn-blocked', 'x-tweet-highlighted'));
    document.querySelectorAll('[data-x-block]').forEach(el => { delete el.dataset.xBlock; });
    document.querySelectorAll('[data-x-lang-block]').forEach(el => { delete el.dataset.xLangBlock; });
    document.querySelectorAll('[data-x-quote-block], [data-x-quote-reason]').forEach(el => {
        if (el.dataset.xQuoteBlock !== 'shown') delete el.dataset.xQuoteBlock;
        delete el.dataset.xQuoteReason;
    });
    relatedPosts.reset({ preserveReveals: filters?.settings?.enabled !== false && filters?.settings?.hideRelatedPosts === true });
    resetCollapsedPosts();
    resetQuoteCards();

    // Waiting rows skip the visibility queue, but their already-known filters
    // must still reflect settings changes. This pass performs no lookup.
    if (filters) {
        for (const element of retryRows) {
            const isUserCell = element.matches(SELECTORS.USER_CELL);
            const screenName = isUserCell ? extractUsernameFromUserCell(element) : extractUsername(element);
            if (!screenName || !isRetryDeferred(element, screenName)) continue;
            applyAvailableFilters(element, screenName, filters);
        }
    }
}

// Coalesce rapid BLOCKED_COUNTRIES/REGIONS/TAGS updates into a single rAF pass.
// Each trigger fires updateBlockedTweets separately; without batching that means
// one full-document querySelectorAll (+ closest()/querySelector per match) per
// trigger. We keep only the LATEST args and run a single scan on the next frame.
let pendingBlockedTweetsUpdate = null;
let pendingBlockedTweetsArgs = null;
let pendingBlockedUsers = null;

/**
 * Update visibility of tweets based on blocked countries and regions.
 * Coalesced: multiple calls within the same frame collapse into one DOM pass
 * using the most recent arguments.
 * @param {Object} filters - current filter snapshot
 * @param {Set<string>|null} changedUsers - optional profile-only update scope
 */
export function updateBlockedTweets(filters, changedUsers = null) {
    pendingBlockedTweetsArgs = filters || {};
    latestFilterSnapshot = pendingBlockedTweetsArgs;
    filterRevision++;
    if (pendingBlockedTweetsUpdate === null) {
        pendingBlockedUsers = changedUsers ? new Set(changedUsers) : null;
    } else if (!changedUsers) {
        pendingBlockedUsers = null;
    } else if (pendingBlockedUsers) {
        for (const user of changedUsers) pendingBlockedUsers.add(user);
    }
    if (pendingBlockedTweetsUpdate !== null) return;

    pendingBlockedTweetsUpdate = requestAnimationFrame(() => {
        pendingBlockedTweetsUpdate = null;
        const args = pendingBlockedTweetsArgs;
        const users = pendingBlockedUsers;
        pendingBlockedTweetsArgs = null;
        pendingBlockedUsers = null;
        if (args) runUpdateBlockedTweets(args, users);
    });
}

/**
 * Re-derive one author from current local evidence. Return whether a hidden row
 * became readable without a badge; the caller decides how to recover that badge.
 */
function updateAuthorBlockState(element, filters, loggedInUser) {
    const screenName = element.dataset.xScreenName;
    const tweet = element.closest(SELECTORS.TWEET);
    const isUserCell = !tweet && element.matches(SELECTORS.USER_CELL);
    if (!tweet && !isUserCell) return false;
    const cachedInfo = screenName ? userInfoCache.get(screenName) : null;
    const wasHidden = element.dataset.xBlock === 'hide';
    const { hide } = applyBlockState(element, tweet,
        resolveAuthorBlockState(element, screenName, cachedInfo, filters, tweet, isUserCell, loggedInUser));
    const badge = element.querySelector(`.${CSS_CLASSES.INFO_BADGE}`);
    if (badge) badge.style.display = hide ? 'none' : '';
    return !badge && wasHidden && !hide;
}

/**
 * Perform the actual single-pass tweet visibility update. See updateBlockedTweets.
 */
function runUpdateBlockedTweets(filters, changedUsers = null, articles = document.querySelectorAll(SELECTORS.TWEET)) {
    const { blockedLanguages, settings, allowedUsers } = filters;
    if (settings.enabled === false) return;
    const newlyVisible = new Set();
    const loggedInUser = getLoggedInUsername();

    document.querySelectorAll('[data-x-screen-name]').forEach(element => {
        const screenName = element.dataset.xScreenName;
        if (changedUsers && !changedUsers.has(screenName?.toLowerCase())) return;
        // People-list rows have no enclosing tweet, but they still need re-deriving when a
        // filter changes — otherwise adding a country would flag nothing on Followers /
        // Following until a reload.
        if (updateAuthorBlockState(element, filters, loggedInUser)) newlyVisible.add(element);
    });

    // Language blocking is per-tweet (not per-author), so re-derive it across ALL
    // articles — this is what makes adding OR removing a language re-apply to
    // already-rendered tweets. applyLanguageBlock authoritatively sets or clears the
    // marker, so a removed language un-hides its tweets. Scoped relationship changes
    // must also revisit language verdicts for the affected main authors.
    articles.forEach(tweet => {
        if (changedUsers && !changedUsers.has(getMainAuthorScreenName(tweet)?.toLowerCase())) return;
        const wasHidden = tweet.dataset.xLangBlock === 'hide';
        applyLanguageBlock(tweet, blockedLanguages, settings, allowedUsers);
        if (wasHidden && tweet.dataset.xLangBlock !== 'hide') {
            tweet.querySelectorAll('[data-x-screen-name]').forEach(element => {
                if (element.closest(SELECTORS.TWEET) === tweet) newlyVisible.add(element);
            });
        }
    });
    // Recover only after both author and language verdicts have settled.
    for (const element of newlyVisible) recoverVisibleElement(element, filters);
    // A changed parent can affect a different author's reply/quote, so this
    // pass cannot use the author-only scope of profile/follow-status updates.
    syncRelatedPosts(filters, articles);
}

/** Resume work that a previous hide verdict short-circuited before badge creation. */
function recoverVisibleElement(element, filters) {
    if (!element.isConnected || filters.settings?.enabled === false ||
        element.dataset.xBlock === 'hide' || element.closest(SELECTORS.TWEET)?.dataset.xLangBlock === 'hide' ||
        element.querySelector(`.${CSS_CLASSES.INFO_BADGE}`)) return;
    const screenName = element.dataset.xScreenName;
    const currentName = element.matches(SELECTORS.USER_CELL)
        ? extractUsernameFromUserCell(element) : extractUsername(element);
    if (!screenName || currentName?.toLowerCase() !== screenName.toLowerCase()) return;

    // Existing location results can restore a badge without any network work.
    if (userInfoCache.has(screenName)) {
        applyAvailableFilters(element, screenName, filters);
        return;
    }
    elementProcessingTokens.delete(element);
    delete element.dataset.xProcessed;
    // The normal queue retains retry deadlines and waits for off-screen rows.
    if (liveProcessElementSafe) queueForVisibility(element, liveProcessElementSafe);
}

// ============================================
// QUOTE REVEAL (issue #32)
// ============================================

let quoteRevealBound = false;

/**
 * Let the reader open a collapsed quote card. Delegated on document
 * in the CAPTURE phase so we run before X's own card handler and can stop it from
 * navigating to the quoted post. Reveal remains tied to the owned quote marker.
 * Idempotent: safe to call more than once.
 */
export function setupQuoteReveal() {
    if (quoteRevealBound) return;
    quoteRevealBound = true;

    const reveal = event => {
        if (relatedPosts.reveal(event)) {
            if (latestFilterSnapshot) updateBlockedTweets(latestFilterSnapshot);
            return;
        }
        if (toggleCollapsedPost(event)) return;
        revealQuote(event);
    };

    document.addEventListener('click', reveal, true);
    const onKeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') reveal(event);
    };
    document.addEventListener('keydown', onKeydown, true);
    observerCleanupFunctions.push(() => {
        document.removeEventListener('click', reveal, true);
        document.removeEventListener('keydown', onKeydown, true);
        quoteRevealBound = false;
    });
}

// ============================================
// SPA NAVIGATION (issue #40)
// ============================================

function releaseElementMarkers(element, currentScreenName) {
    element.querySelector(`.${CSS_CLASSES.INFO_BADGE}`)?.remove();
    elementProcessingTokens.delete(element);
    elementTweetContexts.delete(element);
    elementQuoteContexts.delete(element);
    delete element.dataset.xProcessed;
    delete element.dataset.xScreenName;
    delete element.dataset.xCountry;
    delete element.dataset.xBlock;
    delete element.dataset.xQuoteBlock;
    delete element.dataset.xQuoteReason;
    releaseQuoteCard(element);
    if (isValidScreenName(currentScreenName)) element.dataset.xScreenName = currentScreenName;
}

/**
 * Re-derive post presentation after route or timestamp changes. A newly opened
 * focal post can have been hidden before its identity was known, so its main
 * author must bypass the visibility queue once to recover the badge/lookup.
 * Unknown identity never receives that exception; quoted authors remain lazy.
 */
export function refreshPostContext(filters, processElementSafe) {
    if (!filters) return;
    const focalElements = [];
    const articles = document.querySelectorAll(SELECTORS.TWEET);
    for (const tweet of articles) {
        const previous = postContexts.get(tweet);
        const id = ownPostId(tweet);
        const current = {
            id,
            focal: isFocalTweet(tweet),
            lastKnownId: id || previous?.lastKnownId || null
        };
        postContexts.set(tweet, current);
        const changed = !previous || previous.id !== current.id || previous.focal !== current.focal;
        if (previous?.lastKnownId && current.id && previous.lastKnownId !== current.id) {
            // A reveal belongs to the quoted post in this outer post, not to a
            // recycled article. Route-only changes keep the explicit reveal.
            for (const element of tweet.querySelectorAll('[data-x-quote-block]')) {
                delete element.dataset.xQuoteBlock;
                delete element.dataset.xQuoteReason;
                releaseQuoteCard(element);
            }
        }

        // A username can move to a different article without taking the old
        // article's classes with it. Rebuild those classes from current authors.
        tweet.classList.remove(CSS_CLASSES.TWEET_BLOCKED, 'x-tweet-vpn-blocked', 'x-tweet-highlighted');
        if (!current.focal) continue;
        for (const element of tweet.querySelectorAll(SELECTORS.USERNAME)) {
            if (element.closest(SELECTORS.TWEET) !== tweet || isInsideQuoteTweet(element, tweet)) continue;
            if (!element.dataset.xProcessed ||
                (changed && !element.querySelector(`.${CSS_CLASSES.INFO_BADGE}`))) {
                focalElements.push(element);
            }
        }
    }

    latestFilterSnapshot = filters;
    filterRevision++;
    // Moving a deferred account must not bypass its already-known name/bio/label
    // filters. Restore that state locally while keeping the network deadline.
    for (const element of document.querySelectorAll('[data-x-retry-after]')) {
        const screenName = element.matches(SELECTORS.USER_CELL)
            ? extractUsernameFromUserCell(element) : extractUsername(element);
        if (isValidScreenName(screenName) && isRetryDeferred(element, screenName)) {
            applyAvailableFilters(element, screenName, filters);
        }
    }
    runUpdateBlockedTweets(filters, null, articles);
    for (const element of focalElements) {
        elementProcessingTokens.delete(element);
        delete element.dataset.xProcessed;
        visibility.remove(element);
        processElementSafe(element);
    }
}

/**
 * Drop our markers from elements X has recycled for a DIFFERENT account.
 *
 * processElement already detects recycling — but only when it is actually invoked, and
 * nothing re-invokes it on an in-place SPA navigation. Elements reach it via the
 * MutationObserver (added nodes only) or scanPage, and queueForVisibility skips anything
 * already carrying data-x-processed. So when X reuses the profile header for a different
 * account — swapping only the TEXT inside it, which adds no node matching our selector —
 * the previous account's badge, country and block verdict stay on screen and keep being
 * applied to the new account (reported as @anurag_vb showing @anurag's data).
 *
 * Clearing the markers here is what lets the following scanPage re-derive the row from
 * scratch. Uses the same extractors as processElement, so the two can't disagree about
 * who a given element now belongs to.
 * @param {Function} [debug]
 * @returns {number} how many elements were released
 */
export function releaseRecycledElements(debug) {
    let released = 0;

    document.querySelectorAll('[data-x-screen-name]').forEach(element => {
        const isUserCell = !!element.matches && element.matches(SELECTORS.USER_CELL);
        const current = isUserCell
            ? extractUsernameFromUserCell(element)
            : extractUsername(element);

        const moved = hasChangedElementContext(element);
        // An unchanged handle does not imply an unchanged article.
        if (!current || (current === element.dataset.xScreenName && !moved)) return;

        releaseElementMarkers(element, current);
        released++;
    });

    if (released > 0 && debug) {
        debug(`Navigation: released ${released} recycled element(s)`);
    }
    return released;
}

// X swaps the header content asynchronously after the URL changes, so a single pass can
// land before the new account is in the DOM (we'd re-read the OLD handle and conclude
// nothing changed). Re-check across a short settle window instead.
// ============================================
// CLEANUP
// ============================================

/**
 * Cleanup all observer resources
 */
export function cleanupObservers() {
    // Outstanding lookups may settle after a restored page starts processing again.
    // Invalidate their cache writes independently of row recycling within one session.
    lookups.clear();
    visibility.stop();
    setFilterStatisticsReporter(null);
    liveProcessElementSafe = null;
    for (const cleanupFn of observerCleanupFunctions) {
        try {
            cleanupFn();
        } catch (error) {
            console.error('X-Posed: Observer cleanup error:', error);
        }
    }
    observerCleanupFunctions.length = 0;

    // Cancel any pending coalesced blocked-tweets update
    if (pendingBlockedTweetsUpdate !== null) {
        cancelAnimationFrame(pendingBlockedTweetsUpdate);
        pendingBlockedTweetsUpdate = null;
        pendingBlockedTweetsArgs = null;
        pendingBlockedUsers = null;
    }

    // Clear all processing queues properly
    elementProcessingTokens = new WeakMap();
    elementTweetContexts = new WeakMap();
    elementQuoteContexts = new WeakMap();
    displayNameCounts = new WeakMap();
    postContexts = new WeakMap();
    relatedPosts.reset();
    resetCollapsedPosts();
    tweetCells.reset();
    resetQuoteCards();
    latestFilterSnapshot = null;
    userInfoCache.clear();
}
