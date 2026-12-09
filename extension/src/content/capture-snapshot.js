/**
 * Read a single post into immutable capture data before any asynchronous work.
 * Quoted posts own their author, content and permalink; none falls back to the
 * enclosing post or the current page URL.
 */
import { SELECTORS } from '../shared/constants.js';
import { extractUsername } from '../shared/utils.js';
import { XP_ROLE, xwebNameField } from '../shared/x-layout.js';
import { ownPostId, statusIdOf, xwebPermalink, QUOTE_CARD_SELECTOR } from './post-identity.js';

const ARTICLE = SELECTORS.TWEET;
const AUTHOR = SELECTORS.POST_AUTHOR;
const QUOTE = QUOTE_CARD_SELECTOR;
const TEXT = SELECTORS.TWEET_TEXT;
// The rebuilt app's avatar sits in the author's hover anchor.
const AVATAR = '[data-testid="Tweet-User-Avatar"] img, .x-avatar img';
// Post IDs since November 2010 carry their creation time: milliseconds since
// X's epoch, above the low 22 bits. Older IDs are plain counters.
const FIRST_TIMED_POST_ID = 29700859247n;
const X_EPOCH_MS = 1288834974657;

function scopeOf(node, article) {
    for (let current = node; current && current !== article; current = current.parentElement) {
        if (current.matches(QUOTE) && current.querySelector(AUTHOR)) return current;
    }
    return article;
}

function scopedNodes(scope, selector, article) {
    return Array.from(scope.querySelectorAll(selector)).filter(node =>
        node.closest(ARTICLE) === article && scopeOf(node, article) === scope);
}

function unavailable(isQuote) {
    return new Error(isQuote
        ? 'X has not exposed an unambiguous link for this quoted post. Open the quoted post and try again.'
        : 'This post could not be identified reliably. Open the post and try again.');
}

/** The rebuilt app renders no <time>; the post ID carries the creation time. */
function readXWebIdentity(scope, article, screenName) {
    const isQuote = scope !== article;
    const path = xwebPermalink(isQuote ? scope : article);
    const id = statusIdOf(path);
    if (!id || (!isQuote && id !== ownPostId(article))) throw unavailable(isQuote);
    const author = /^\/([a-zA-Z0-9_]{1,15})\/status\//.exec(new URL(path, 'https://x.com').pathname)?.[1];
    if (author && author.toLowerCase() !== screenName.toLowerCase()) throw unavailable(isQuote);
    const timed = BigInt(id) >= FIRST_TIMED_POST_ID;
    return {
        timestamp: timed ? new Date(Number(BigInt(id) >> 22n) + X_EPOCH_MS).toISOString() : '',
        tweetUrl: `https://x.com/i/status/${id}`
    };
}

function readIdentity(scope, article, screenName) {
    if (article.hasAttribute(XP_ROLE.POST)) return readXWebIdentity(scope, article, screenName);
    const isQuote = scope !== article;
    const ownId = isQuote ? null : ownPostId(article);
    if (!isQuote && !ownId) throw unavailable(false);

    const candidates = [];
    for (const time of scopedNodes(scope, 'time', article)) {
        if (time.closest(TEXT)) continue;
        const link = time.closest('a[href]');
        if (!link || (!scope.contains(link) && link !== scope)) continue;
        if (link !== scope && link.querySelector(`${AUTHOR}, ${TEXT}`)) continue;
        const href = link.getAttribute('href');
        const id = statusIdOf(href);
        if (!id || (!isQuote && id !== ownId)) continue;
        const path = new URL(href, 'https://x.com').pathname;
        const author = path.startsWith('/i/status/') ? null : /^\/([a-zA-Z0-9_]{1,15})\/status\//.exec(path)?.[1];
        if (author && author.toLowerCase() !== screenName.toLowerCase()) throw unavailable(isQuote);
        candidates.push({ id, timestamp: time.getAttribute('datetime') || time.textContent.trim() });
    }
    if (!candidates.length || new Set(candidates.map(item => item.id)).size !== 1 ||
        new Set(candidates.map(item => item.timestamp)).size !== 1) throw unavailable(isQuote);

    return {
        timestamp: candidates[0].timestamp,
        // Keep every shared source independent of the author's current handle.
        tweetUrl: `https://x.com/i/status/${candidates[0].id}`
    };
}

function textWithEmoji(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1) return '';
    if (node.matches('.x-info-badge')) return '';
    if (node.tagName === 'IMG') return node.getAttribute('alt') || '';
    if (node.tagName === 'BR') return '\n';
    return Array.from(node.childNodes, textWithEmoji).join('');
}

/**
 * @param {HTMLElement} article
 * @param {string} screenName - Account owning the metadata supplied by the badge.
 * @param {HTMLElement|null} sourceAuthor - The clicked badge's live author header.
 * @returns {Readonly<object>} Detached data only, including frozen media and metrics.
 */
export function extractCaptureSnapshot(article, screenName, sourceAuthor = null) {
    if (!article?.matches(ARTICLE) || !article.isConnected ||
        typeof screenName !== 'string' || !/^[a-zA-Z0-9_]{1,15}$/.test(screenName)) {
        throw unavailable(false);
    }
    let author = sourceAuthor;
    if (!author) {
        const mainAuthors = scopedNodes(article, AUTHOR, article);
        if (mainAuthors.length !== 1) throw unavailable(false);
        [author] = mainAuthors;
    }
    if (!author.matches(AUTHOR) || author.closest(ARTICLE) !== article || !article.contains(author) ||
        extractUsername(author)?.toLowerCase() !== screenName.toLowerCase()) {
        throw new Error('The account on this post changed. Refresh X and try again.');
    }

    const scope = scopeOf(author, article);
    const scopedAuthors = scopedNodes(scope, AUTHOR, article);
    if (scopedAuthors.length !== 1 || scopedAuthors[0] !== author) throw unavailable(scope !== article);
    const identity = readIdentity(scope, article, screenName);
    const name = author.hasAttribute(XP_ROLE.AUTHOR)
        ? xwebNameField(author)
        : author.querySelector('a[role="link"] span, [dir="ltr"] span');
    const texts = scopedNodes(scope, TEXT, article);
    if (texts.length > 1) throw unavailable(scope !== article);
    const avatar = scopedNodes(scope, AVATAR, article)[0];
    const mediaUrls = scopedNodes(scope, SELECTORS.POST_IMAGE, article)
        .map(image => image.currentSrc || image.src).filter(src => src && !src.includes('emoji'));
    const metric = selector => {
        const control = scopedNodes(scope, selector, article)[0];
        // The rebuilt app keeps the visible count apart from a label such as "Views".
        const value = (control?.querySelector('.x-animated-count-visual') || control)?.textContent.trim();
        return value && value !== '0' ? value : null;
    };

    return Object.freeze({
        ...identity,
        screenName,
        displayName: textWithEmoji(name).trim() || screenName,
        profileImageUrl: avatar?.currentSrc || avatar?.src || null,
        tweetText: textWithEmoji(texts[0]),
        mediaUrls: Object.freeze(mediaUrls),
        metrics: Object.freeze({
            replies: metric('[data-testid="reply"], [data-engagement-action="reply"]'),
            retweets: metric('[data-testid="retweet"], [data-engagement-action="retweet"]'),
            likes: metric('[data-testid="like"], [data-engagement-action="like"]'),
            views: metric('a[href*="/analytics"]')
        })
    });
}
