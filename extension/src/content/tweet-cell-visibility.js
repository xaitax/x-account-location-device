/** Remove native row frames only when every post they own is hidden by X-Posed. */
import { SELECTORS, qualifySelector } from '../shared/constants.js';
import { quoteCardOf } from './post-identity.js';

const ARTICLE = SELECTORS.TWEET;
const CELL = SELECTORS.CELL;
const AUTHOR = SELECTORS.POST_AUTHOR;
const TEXT = SELECTORS.TWEET_TEXT;
const MARKER = 'data-x-cell-hidden';
const OWNED_UI = '.x-info-badge, .x-quote-placeholder, .x-collapse-toggle';
const POST_FACTS = `${ARTICLE}, ${AUTHOR}, ${TEXT}, time`;

/** Native identity/language changes need a verdict pass even on visible rows. */
export function isPostContextAttribute(target, name) {
    if (!target || target.closest(OWNED_UI)) return false;
    if (name === 'data-testid') {
        return target.matches(`${ARTICLE}, ${AUTHOR}, ${TEXT}`) ||
            !!(target.matches(CELL) && target.querySelector(ARTICLE));
    }
    if (!target.closest(ARTICLE)) return false;
    return (name === 'lang' && target.matches(TEXT)) ||
        (name === 'datetime' && target.matches('time')) ||
        (name === 'href' && !!(target.closest(AUTHOR) || target.querySelector('time')));
}

export function createTweetCellVisibility() {
    // Retain only marked cells. Removal records and reset release these references,
    // including a detached row that X might later put back into its virtual list.
    const hiddenCells = new Set();

    function release(cell) {
        if (!cell) return false;
        hiddenCells.delete(cell);
        if (!cell.hasAttribute(MARKER)) return false;
        cell.removeAttribute(MARKER);
        return true;
    }

    function postHidden(post) {
        // These states deliberately keep a Show post control or a revealed post.
        if (['hide', 'shown'].includes(post.dataset.xRelatedBlock)) return false;
        if (post.dataset.xLangBlock === 'hide') return true;
        return [...post.querySelectorAll(qualifySelector(AUTHOR, '[data-x-block="hide"]'))].some(author =>
            author.closest(ARTICLE) === post && !quoteCardOf(author, post));
    }

    function sync(article) {
        if (!article?.matches(ARTICLE) || !article.isConnected) return;
        const cell = article.closest(CELL);
        if (!cell) return;
        const posts = [...cell.querySelectorAll(ARTICLE)].filter(post =>
            post.closest(CELL) === cell && !post.parentElement.closest(ARTICLE));
        // A native row can own several posts: one hidden sibling must not remove
        // a visible post, and a nested quote never decides its parent's visibility.
        if (!posts.length || !posts.every(postHidden)) { release(cell); return; }
        if (cell.getAttribute(MARKER) !== 'true') cell.setAttribute(MARKER, 'true');
        hiddenCells.add(cell);
    }

    function ownedUI(node) {
        const element = node.nodeType === 1 ? node : node.parentElement;
        return !!element?.closest(OWNED_UI);
    }

    function containsPostFacts(node) {
        return node.nodeType === 1 && (node.matches(POST_FACTS) ||
            (node.firstElementChild && node.querySelector(POST_FACTS)));
    }

    function releaseTree(node) {
        if (node.nodeType !== 1) return false;
        let changed = node.matches(CELL) ? release(node) : false;
        if (node.firstElementChild) {
            for (const cell of node.querySelectorAll(qualifySelector(CELL, `[${MARKER}]`))) changed = release(cell) || changed;
        }
        return changed;
    }

    /** Release stale frames before the existing observer queues work by visibility. */
    function releaseMutations(mutations) {
        let changed = false;
        for (const mutation of mutations) {
            const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
            if (!target || ownedUI(target)) continue;
            // A recycled cell can stop matching CELL before we see its record.
            if (mutation.type === 'attributes' && mutation.attributeName === 'data-testid' &&
                target.hasAttribute(MARKER)) changed = release(target) || changed;
            const cell = target.closest(CELL);
            if (mutation.type === 'childList') {
                const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
                if (!nodes.some(node => !ownedUI(node))) continue;
                for (const node of mutation.removedNodes) changed = releaseTree(node) || changed;
                // A restored marked cell may not have been seen before removal.
                for (const node of mutation.addedNodes) changed = releaseTree(node) || changed;
                const nativeFactsChanged = target.matches(CELL) || target.closest(`${AUTHOR}, ${TEXT}, time`) ||
                    nodes.some(containsPostFacts);
                if (nativeFactsChanged && cell?.hasAttribute(MARKER)) changed = release(cell) || changed;
            } else if (cell?.hasAttribute(MARKER)) {
                const nativeFactsChanged = mutation.type === 'characterData'
                    ? target.closest(`${AUTHOR}, ${TEXT}, time`)
                    : mutation.attributeName === 'data-testid' ||
                        (mutation.attributeName === 'href' && (target.closest(AUTHOR) || target.querySelector('time'))) ||
                        (mutation.attributeName === 'datetime' && target.matches('time')) ||
                        (mutation.attributeName === 'lang' && target.matches(TEXT));
                if (nativeFactsChanged) changed = release(cell) || changed;
            }
        }
        return changed;
    }

    function reset() {
        for (const cell of hiddenCells) cell.removeAttribute(MARKER);
        hiddenCells.clear();
    }

    return { sync, releaseMutations, reset };
}
