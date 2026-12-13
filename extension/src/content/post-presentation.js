/** Owns the markers and controls attached to a post and its quoted cards. */
import { CSS_CLASSES } from '../shared/constants.js';
import { ACCOUNT_COUNT_FILTERS } from '../shared/account-counts.js';
import { isFocalTweet, QUOTE_CARD_SELECTOR, quoteCardOf } from './post-identity.js';
import { createTweetCellVisibility } from './tweet-cell-visibility.js';
import { createFilterPlaceholder, updateFilterPlaceholder } from './filter-placeholder.js';

export let filterStatisticsReporter = null;
export const tweetCells = createTweetCellVisibility();

/** The content session owns reporting. Standalone observers perform no messaging. */
export function setFilterStatisticsReporter(reporter) {
    filterStatisticsReporter = reporter;
}

export const BLOCK_REASON_LABELS = {
    account: 'Account',
    country: 'Country', region: 'Region', tag: 'Display name', bio: 'Bio or profile location',
    link: 'Linked domain / URL', label: 'Account label', affiliation: 'Affiliation',
    vpn: 'Location warning', language: 'Post language',
    ...Object.fromEntries(ACCOUNT_COUNT_FILTERS.map(({ reason, label }) => [reason, label]))
};
export const QUOTE_PLACEHOLDER_CLASS = 'x-quote-placeholder';
let quotePlaceholders = new WeakMap();
let quoteCards = new WeakMap();
let quoteOwners = new WeakMap();

function clearQuotePlaceholder(element) {
    const placeholder = quotePlaceholders.get(element);
    if (!placeholder) return;
    placeholder.remove();
    quotePlaceholders.delete(element);
}

export function releaseQuoteCard(element) {
    const card = quoteCards.get(element);
    if (card && quoteOwners.get(card) === element) {
        delete card.dataset.xQuoteState;
        quoteOwners.delete(card);
    }
    quoteCards.delete(element);
    clearQuotePlaceholder(element);
}

/** Only our own button is managed; X retains ownership of the quoted content. */
function syncQuotePlaceholder(element, reasons) {
    const card = quoteCardOf(element);
    if (quoteCards.get(element) && quoteCards.get(element) !== card) releaseQuoteCard(element);
    if (card) {
        const oldOwner = quoteOwners.get(card);
        if (oldOwner && oldOwner !== element) releaseQuoteCard(oldOwner);
        quoteOwners.set(card, element);
        quoteCards.set(element, card);
        if (element.dataset.xQuoteBlock) card.dataset.xQuoteState = element.dataset.xQuoteBlock;
        else delete card.dataset.xQuoteState;
    }
    let placeholder = quotePlaceholders.get(element);
    if (placeholder && placeholder.parentElement !== card) {
        clearQuotePlaceholder(element);
        placeholder = null;
    }
    // X can replace just the author node while retaining the card and our button.
    // Retire buttons owned by the old node before creating or clearing this one.
    if (card) {
        for (const child of card.children) {
            if (child.classList.contains(QUOTE_PLACEHOLDER_CLASS) && child !== placeholder) child.remove();
        }
    }
    if (!card || element.dataset.xQuoteBlock !== 'hide') {
        clearQuotePlaceholder(element);
        return;
    }
    if (!placeholder || !placeholder.isConnected) {
        placeholder = createFilterPlaceholder({ title: 'Quoted post hidden', action: 'Show quoted post' });
        card.prepend(placeholder);
        quotePlaceholders.set(element, placeholder);
    }
    const labels = reasons.map(reason => BLOCK_REASON_LABELS[reason]).filter(Boolean);
    const summary = labels.slice(0, 2).join(' · ') + (labels.length > 2 ? ` · +${labels.length - 2} more` : '');
    const description = labels.length ? `Hidden because: ${labels.join(', ')}.` : 'Matches your filters.';
    updateFilterPlaceholder(placeholder, { reasonText: summary, description });
}

/**
 * Apply a row's block/highlight/VPN state to the username element and its tweet
 * article AUTHORITATIVELY: every reason re-sets the marker it owns and clears the
 * ones that no longer apply. This is what lets the timeline recover when a setting
 * flips (e.g. re-enabling "Show VPN/Proxy Users") or when X recycles a row that was
 * hidden under a previous setting — the old code only ever ADDED markers, so a hidden
 * row stayed hidden until a hard reload.
 *
 * All filters honor the hide-vs-highlight preference. The persistent data-x-block
 * marker lets CSS :has() keep the article styled after X wipes our class.
 *
 * Shared by the per-element resolution path (applyInfoToElement) and the bulk
 * re-derive pass (runUpdateBlockedTweets) so the two can never disagree about a row.
 * @param {HTMLElement} element
 * @param {HTMLElement|null} tweet
 * @param {{isListBlocked: boolean, isVpnHidden: boolean, highlightMode: boolean, isQuote?: boolean, neverHide?: boolean, reasons?: string[]}} state
 * @returns {{hide: boolean, highlight: boolean}}
 */
export function applyBlockState(element, tweet, { isListBlocked, isVpnHidden, highlightMode, isQuote = false, neverHide = false, reasons = [] }) {
    // A quoted author lives INSIDE someone else's tweet, so it must never decide the
    // fate of the row (issue #32) — the article-level `:has([data-x-block="hide"])`
    // rule can't tell a quoted marker from the main author's. Mark the quoted username
    // element in its own namespace instead and let CSS collapse only the quote card.
    if (isQuote) {
        delete element.dataset.xBlock;
        const quoteHighlight = isListBlocked && highlightMode;
        // Never re-collapse a card the reader explicitly revealed (see setupQuoteReveal).
        // Element recycling deletes the marker, so a reused row can't inherit 'shown'.
        if (element.dataset.xQuoteBlock !== 'shown') {
            element.dataset.xQuoteBlock = isListBlocked
                ? (highlightMode ? 'highlight' : 'hide')
                : '';
            // Names the filter on the collapsed card's placeholder (issue #42). Written
            // alongside the verdict it belongs to, and cleared with it, so a row that
            // stops being blocked — or gets recycled — can never keep a stale reason.
            element.dataset.xQuoteReason = isListBlocked ? reasons[0] || '' : '';
        }
        syncQuotePlaceholder(element, reasons);
        tweetCells.sync(tweet);
        filterStatisticsReporter?.schedule(tweet);
        // Always report hide:false: the row stays, and the badge is still built so it's
        // already in place inside the card when the reader reveals it.
        return { hide: false, highlight: quoteHighlight };
    }

    delete element.dataset.xQuoteBlock;
    delete element.dataset.xQuoteReason;
    releaseQuoteCard(element);

    // People lists (Followers, Verified followers, Following) only ever FLAG a row.
    // Removing someone from your own follower list hides the information you opened
    // the page to read, and leaves the count looking wrong. Every filter highlights there.
    const matchesFilter = isListBlocked || isVpnHidden;
    // Broad filters keep a deliberately opened post readable, but an explicit
    // account-ID rule must honor Hide even here. People rows and posts the reader
    // explicitly revealed keep their existing exceptions; quotes were handled above.
    const keepVisible = neverHide || tweet?.dataset.xRelatedBlock === 'shown' ||
        (isFocalTweet(tweet) && !reasons.includes('account'));
    const hide = !keepVisible && matchesFilter && !highlightMode;
    const highlight = !hide && matchesFilter;

    if (tweet) {
        tweet.classList.toggle(CSS_CLASSES.TWEET_BLOCKED, hide);
        tweet.classList.toggle('x-tweet-vpn-blocked', isVpnHidden && hide);
        tweet.classList.toggle('x-tweet-highlighted', highlight);
    }
    element.dataset.xBlock = hide ? 'hide' : (highlight ? 'highlight' : '');
    tweetCells.sync(tweet);
    filterStatisticsReporter?.schedule(tweet);

    return { hide, highlight };
}

export function revealQuote(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    const card = target.closest(QUOTE_CARD_SELECTOR);
    if (!card || card.dataset.xQuoteState !== 'hide') return;

    const marker = quoteOwners.get(card);
    if (!marker || marker.dataset.xQuoteBlock !== 'hide' || quoteCardOf(marker) !== card) return;

    // Swallow the interaction before X navigates to the quoted post.
    event.preventDefault();
    event.stopPropagation();
    marker.dataset.xQuoteBlock = 'shown';
    card.dataset.xQuoteState = 'shown';
    const hadFocus = card.contains(document.activeElement);
    clearQuotePlaceholder(marker);
    if (hadFocus) card.focus({ preventScroll: true });
}

export function resetQuoteCards() {
    document.querySelectorAll('[data-x-quote-state]').forEach(el => { delete el.dataset.xQuoteState; });
    document.querySelectorAll(`.${QUOTE_PLACEHOLDER_CLASS}`).forEach(el => el.remove());
    quotePlaceholders = new WeakMap();
    quoteCards = new WeakMap();
    quoteOwners = new WeakMap();
}
