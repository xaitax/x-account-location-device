/** Read one author's own name and labels, including quoted and people rows. */
import { SELECTORS } from '../shared/constants.js';
import { XP_ROLE, xwebNameField, xwebScreenName } from '../shared/x-layout.js';
import { captureDisplayName, emojiImageText } from './display-name.js';
import { QUOTE_CARD_SELECTOR, quoteCardOf } from './post-identity.js';

export function isInsideQuoteTweet(element, tweet = element.closest(SELECTORS.TWEET)) {
    return quoteCardOf(element, tweet) !== null;
}

/**
 * Extract display name including emojis from an element
 * X renders emojis as images (sometimes with an empty alt), so reconstruct the text.
 * @param {HTMLElement} element - The username element
 * @param {boolean} [includePresentation] - Retain safe artwork for the hovercard.
 * @param {string|null} [screenName] - Restrict fallback links to this author.
 * @returns {string|Object} - Plain name for filters, or local presentation data.
 */
export function extractDisplayName(element, includePresentation = false, screenName = null) {
    const result = (node, text) => includePresentation ? captureDisplayName(node, text) || { text } : text;
    // Prefer this author's own username container. Searching the whole article
    // reads the main author's name again when processing a quoted author (#57).
    const tweet = element.closest(SELECTORS.TWEET);
    const userCell = element.closest(SELECTORS.USER_CELL);
    const ownName = element.closest(SELECTORS.USERNAME);
    const quoteCard = isInsideQuoteTweet(element, tweet)
        ? element.closest(QUOTE_CARD_SELECTOR)
        : null;
    const container = ownName || quoteCard || userCell || tweet;
    if (!container) return '';

    // The rebuilt app marks its name owners; their name field is explicit.
    const xwebOwner = element.closest(`[${XP_ROLE.AUTHOR}], [${XP_ROLE.USER_CELL}]`);
    if (xwebOwner) {
        const field = xwebNameField(xwebOwner);
        const displayName = field ? extractTextWithEmojis(field) : '';
        return displayName ? result(field, displayName) : '';
    }

    const belongsToAuthor = node => !tweet || !!quoteCard || !isInsideQuoteTweet(node, tweet);
    const isProfileLink = node => {
        const match = /^\/([a-zA-Z0-9_]{1,15})\/?$/.exec(node.getAttribute('href') || '');
        return !!match && (!screenName || match[1].toLowerCase() === screenName.toLowerCase());
    };

    // Method 1: Look for User-Name testid which contains display name and @handle
    const userNameContainer = ownName || Array.from(container.querySelectorAll(SELECTORS.USERNAME))
        .find(belongsToAuthor);
    if (userNameContainer) {
        // Captured X markup puts the display-name text in the first directional
        // block of the first group. In quotes this group has no profile anchor.
        // Read only that field, not the sibling handle, time or affiliation badge.
        // A real display name may itself begin with @; this is not the handle field.
        const nameGroup = userNameContainer.firstElementChild;
        const nameField = nameGroup?.matches('div[dir]')
            ? nameGroup
            : nameGroup?.querySelector('div[dir]');
        const handleGroup = nameGroup?.nextElementSibling;
        const hasSeparateHandle = handleGroup && Array.from(handleGroup.querySelectorAll('span'))
            .some(span => /^@[a-zA-Z0-9_]{1,15}$/.test(span.textContent.trim()));
        // An incomplete header may contain only the handle group. Do not treat
        // that as a name while X is still constructing or recycling the row.
        if (hasSeparateHandle && nameField && !nameField.querySelector('time') &&
            nameField.closest(SELECTORS.USERNAME) === userNameContainer) {
            const displayName = extractTextWithEmojis(nameField);
            if (displayName) return result(nameField, displayName);
        }

        // The first link usually contains the display name
        const displayNameLink = Array.from(userNameContainer.querySelectorAll('a[href^="/"]'))
            .find(isProfileLink);
        if (displayNameLink) {
            const displayName = extractTextWithEmojis(displayNameLink);
            if (displayName && !displayName.startsWith('@')) {
                return result(displayNameLink, displayName);
            }
        }
    }

    // Method 2: Look for profile links with role="link"
    const profileLinks = container.querySelectorAll('a[href^="/"][role="link"]');
    for (const link of profileLinks) {
        if (!belongsToAuthor(link) || !isProfileLink(link)) continue;
        const displayName = extractTextWithEmojis(link);
        // Skip if it looks like a @username or if it's empty
        if (displayName && !displayName.startsWith('@') && displayName.length > 0) {
            return result(link, displayName);
        }
    }

    // Method 3: Check the element itself if it contains the display name
    const parentSpan = element.closest('span');
    if (parentSpan) {
        const displayName = extractTextWithEmojis(parentSpan);
        if (displayName && !displayName.startsWith('@')) {
            return result(parentSpan, displayName);
        }
    }

    return '';
}

/**
 * Extract text content including emoji image text from an element
 * @param {HTMLElement} element - Element to extract text from
 * @returns {string} - Text with emojis
 */
function extractTextWithEmojis(element) {
    let result = '';

    const walker = document.createTreeWalker(
        element,
        NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
        {
            acceptNode: node => {
                if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
                if (node.nodeName === 'IMG') return NodeFilter.FILTER_ACCEPT;
                return NodeFilter.FILTER_SKIP;
            }
        }
    );

    let node;
    while ((node = walker.nextNode())) {
        if (node.nodeType === Node.TEXT_NODE) {
            result += node.textContent;
        } else if (node.nodeName === 'IMG') {
            result += emojiImageText(node);
        }
    }

    return result.trim();
}

// X's authenticity labels render on BOTH the timeline row and the profile header, but not
// identically: the timeline wraps the label in a link to the authenticity policy, while the
// profile header is bare divs. Only the icon and the text are common to both, so we match on
// any of the three and normalise afterwards.
const ACCOUNT_TYPE_LINK_SELECTOR = 'a[href*="rules-and-policies/authenticity"]';
const ACCOUNT_TYPE_IMG_SELECTOR = 'img[src*="-mask."]';
const ACCOUNT_TYPE_SELECTOR = `${ACCOUNT_TYPE_LINK_SELECTOR}, ${ACCOUNT_TYPE_IMG_SELECTOR}`;

// How far up from a username element to look when there is no enclosing article to scope
// to (profile header, people-list row). Bounded so a neighbouring row's label can't leak in.
const ACCOUNT_TYPE_MAX_ANCESTORS = 5;

/**
 * First account-type label node inside `scope`, skipping any that belongs to a quoted
 * account when `tweetForQuoteCheck` is supplied.
 */
function firstAccountTypeNode(scope, tweetForQuoteCheck, card = null) {
    const nodes = scope.querySelectorAll(ACCOUNT_TYPE_SELECTOR);
    for (const node of nodes) {
        if (tweetForQuoteCheck && (node.closest(SELECTORS.TWEET) !== tweetForQuoteCheck ||
            quoteCardOf(node, tweetForQuoteCheck) !== card)) continue;
        return node;
    }
    return null;
}

/**
 * Normalise a matched node to the element that actually carries the label TEXT.
 * On the timeline that is the anchor; on a profile header there is no anchor, so climb
 * from the icon to the nearest small ancestor holding the text.
 */
function accountTypeRoot(node) {
    const link = node.closest?.(ACCOUNT_TYPE_LINK_SELECTOR);
    if (link) return link;

    // On the profile header the icon sits five wrappers below the element that also holds
    // the label text, so the climb needs real headroom; the length guard below — not the
    // depth — is what stops us swallowing the whole header if X restructures this.
    let el = node.parentElement;
    for (let i = 0; i < 8 && el; i++) {
        const text = el.textContent.trim();
        if (text.length > 0 && text.length <= 60) return el;
        el = el.parentElement;
    }
    return node;
}

/**
 * Locate the account-type label that belongs to THIS username element.
 * @param {HTMLElement} element
 * @param {HTMLElement|null} tweet
 * @returns {HTMLElement|null}
 */
function findAccountTypeNode(element, tweet) {
    // A quoted account's label lives inside the quote card and must not be read as the
    // main author's (and vice versa) — same separation as the rest of the quote handling.
    if (isInsideQuoteTweet(element, tweet)) {
        const card = quoteCardOf(element, tweet);
        return card ? firstAccountTypeNode(card, tweet, card) : null;
    }

    if (tweet) return firstAccountTypeNode(tweet, tweet);

    // Profile header / people-list row: no article to bound the search, so walk up.
    let scope = element.parentElement;
    for (let i = 0; i < ACCOUNT_TYPE_MAX_ANCESTORS && scope; i++) {
        const found = firstAccountTypeNode(scope, null);
        if (found) return found;
        scope = scope.parentElement;
    }
    return null;
}

/**
 * Matchable tokens for an account's authenticity label, or null when it has none.
 *
 * Deliberately returns several tokens rather than one canonical type, because we cannot
 * assume how X names things: the label text ("Parody account") carries the type but is
 * localised, while the icon asset (".../parody-mask.<hash>.svg") is locale-independent but
 * only carries the type if X ships a distinct asset per label. Emitting both means a
 * blocked value matches whichever of the two happens to be meaningful — and an authenticity
 * label X adds in future is still captured instead of silently ignored.
 * @param {HTMLElement} element
 * @param {HTMLElement|null} tweet
 * @returns {Set<string>|null} lowercase tokens, e.g. {"parody account", "parody"}
 */
export function getAccountTypeTokens(element, tweet) {
    const node = findAccountTypeNode(element, tweet);
    if (!node) return null;

    const tokens = new Set();
    const root = accountTypeRoot(node);

    const text = (root.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (text && text.length <= 60) {
        tokens.add(text);
        const firstWord = text.split(' ')[0];
        if (firstWord) tokens.add(firstWord);
    }

    const img = node.tagName === 'IMG' ? node : root.querySelector('img');
    const assetMatch = (img?.getAttribute('src') || '').match(/\/([a-z0-9]+)-mask\./i);
    if (assetMatch) tokens.add(assetMatch[1].toLowerCase());

    return tokens.size > 0 ? tokens : null;
}

/**
 * Extract username from a UserCell element
 */
export function extractUsernameFromUserCell(userCell) {
    // The rebuilt app's people rows link to the account they show.
    if (userCell.hasAttribute(XP_ROLE.USER_CELL)) return xwebScreenName(userCell);

    // Method 1: Look for UserAvatar-Container-{username} testid
    const avatarContainer = userCell.querySelector('[data-testid^="UserAvatar-Container-"]');
    if (avatarContainer) {
        const testId = avatarContainer.getAttribute('data-testid');
        const match = testId.match(/UserAvatar-Container-(.+)/);
        if (match) {
            return match[1];
        }
    }

    // Method 2: Look for profile links
    const profileLinks = userCell.querySelectorAll('a[href^="/"]');
    for (const link of profileLinks) {
        const href = link.getAttribute('href');
        if (href.includes('/') && href.split('/').length === 2) {
            const screenName = href.slice(1);
            if (/^[a-zA-Z0-9_]+$/.test(screenName)) {
                return screenName;
            }
        }
    }

    return null;
}
