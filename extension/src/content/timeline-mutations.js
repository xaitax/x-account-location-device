/** DOM discovery only. Lookups, verdicts and row ownership belong to the observer. */
import { SELECTORS, CSS_CLASSES, qualifySelector } from '../shared/constants.js';
import { isAccountCountThreshold } from '../shared/account-counts.js';
import { isXWebApp, markXWebRoles } from '../shared/x-layout.js';
import { VERIFIED_BADGE_SELECTOR } from './verified-badge.js';
import { COLLAPSE_BUTTON, QUOTE_PLACEHOLDER_CLASS, tweetCells } from './post-presentation.js';
import { isPostContextAttribute } from './tweet-cell-visibility.js';
import { watchNavigation } from './timeline-scheduler.js';

export const COMBINED_USER_SELECTOR = `${SELECTORS.USERNAME}, ${SELECTORS.USER_CELL}`;
const CONTEXT_SELECTOR = ['time', SELECTORS.TWEET, SELECTORS.USERNAME].join(', ');
const PREVIEW_SELECTOR = SELECTORS.TWEET_TEXT +
    ', [data-testid="Tweet-User-Avatar"], img[src*="/profile_images/"], img[src*="/default_profile_images/"]';

function changesContext({ target, addedNodes, removedNodes }) {
    const author = target.closest?.(SELECTORS.USERNAME);
    const preview = target.closest?.('[data-x-collapse-preview]');
    for (const nodes of [addedNodes, removedNodes]) {
        for (const node of nodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            if (node.matches(CONTEXT_SELECTOR) || (node.firstElementChild && node.querySelector(CONTEXT_SELECTOR))) return true;
            if (preview && (node.matches(PREVIEW_SELECTOR) ||
                (node.firstElementChild && node.querySelector(PREVIEW_SELECTOR)))) return true;
            // A verification mark can change without replacing its author.
            if (author && (node.matches(VERIFIED_BADGE_SELECTOR) || target.closest(VERIFIED_BADGE_SELECTOR) ||
                (node.firstElementChild && node.querySelector(VERIFIED_BADGE_SELECTOR)))) return true;
        }
    }
    return false;
}

/**
 * Start MutationObserver for DOM changes
 */
export function watchTimeline({ isEnabled, getFilters, scanPage, refreshContext, refreshNames, needsProcessing, queue }) {
    let pendingElements = new Set();
    let processTimeout = null;
    let contextFrame = null;
    let nameFrame = null;
    const pendingNameElements = new Set();
    const nameOwnerSelector = qualifySelector(COMBINED_USER_SELECTOR, '[data-x-screen-name]');
    const filterControls = `.${QUOTE_PLACEHOLDER_CLASS}, .${COLLAPSE_BUTTON}`;
    const ownedNameUI = `.${CSS_CLASSES.INFO_BADGE}, ${filterControls}`;
    const nameRuleActive = filters => isAccountCountThreshold(filters?.settings?.minDisplayNameDigits, 50) &&
        filters.settings.minDisplayNameDigits > 0;
    const isOwnedNameUI = node => {
        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        return !!element?.closest(ownedNameUI);
    };

    const scheduleNameRefresh = target => {
        const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
        if (!element || isOwnedNameUI(element)) return;
        // A people-list name can sit inside an unprocessed User-Name. Its processed
        // UserCell is the owner; quoted names retain their own nearest author root.
        const owner = element.closest(nameOwnerSelector);
        if (!owner) return;
        pendingNameElements.add(owner);
        if (nameFrame !== null) return;
        nameFrame = requestAnimationFrame(() => {
            nameFrame = null;
            const elements = Array.from(pendingNameElements);
            pendingNameElements.clear();
            const filters = getFilters();
            if (!isEnabled() || !nameRuleActive(filters)) return;
            refreshNames(elements, filters);
        });
    };

    const scheduleContextRefresh = () => {
        if (contextFrame !== null) return;
        contextFrame = requestAnimationFrame(() => {
            contextFrame = null;
            if (!isEnabled()) return;
            // This scan covers every pending insertion. Leave the 50 ms flush in
            // place only when frames are suspended (e.g. a background tab).
            pendingElements.clear();
            if (processTimeout !== null) clearTimeout(processTimeout);
            processTimeout = null;
            refreshContext();
            scanPage();
        });
    };

    const processPending = () => {
        if (pendingElements.size === 0) return;

        const elements = pendingElements;
        pendingElements = new Set();

        if (!isEnabled()) return;
        for (const element of elements) {
            if (element.isConnected) queue(element);
        }
    };

    const scheduleProcessing = () => {
        if (processTimeout !== null) return;
        processTimeout = setTimeout(() => {
            processTimeout = null;
            processPending();
        }, 50);
    };

    // Post identity and focal status can change while the author stays the same.
    const onNavigate = () => {
        if (!isEnabled()) return;
        scheduleContextRefresh();
    };
    const navigation = watchNavigation(onNavigate);

    const observer = new MutationObserver(mutations => {
        if (!isEnabled()) return;

        // In the rebuilt app, mark new posts, authors and people rows before
        // anything below reads them (see shared/x-layout.js).
        markAddedXWebRoles(mutations);

        if (tweetCells.releaseMutations(mutations)) scheduleContextRefresh();

        // One string compare per batch; only does real work when the path changed.
        navigation.check();
        const watchNames = nameRuleActive(getFilters());

        for (const mutation of mutations) {
            if (watchNames && (mutation.type === 'characterData' ||
                (mutation.type === 'attributes' && mutation.target.tagName === 'IMG' &&
                    ['alt', 'src'].includes(mutation.attributeName)) ||
                (mutation.type === 'childList' && [...mutation.addedNodes, ...mutation.removedNodes]
                    .some(node => !isOwnedNameUI(node))))) {
                scheduleNameRefresh(mutation.target);
            }
            if (mutation.type === 'characterData') continue;
            if (mutation.type === 'attributes') {
                // A visible row must be rechecked too: for example its language
                // can change from allowed to filtered without replacing any node.
                if (isPostContextAttribute(mutation.target, mutation.attributeName)) scheduleContextRefresh();
                if (mutation.attributeName === 'fill' &&
                    mutation.target.closest(VERIFIED_BADGE_SELECTOR)?.closest(SELECTORS.USERNAME)) {
                    scheduleContextRefresh();
                }
                continue;
            }
            if (mutation.target.closest?.(filterControls)) continue;
            if (contextFrame === null && Array.prototype.some.call(mutation.removedNodes, node => node.matches?.(filterControls)) &&
                (mutation.target.dataset?.xCollapseToggle ||
                    mutation.target.querySelector?.('[data-x-quote-block="hide"], [data-x-quote-block="collapse"]'))) {
                scheduleContextRefresh();
            }
            // One scheduled context pass covers all further structural changes.
            if (contextFrame === null && changesContext(mutation)) scheduleContextRefresh();
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                if (node.matches(COMBINED_USER_SELECTOR) && needsProcessing(node)) pendingElements.add(node);
                if (!node.firstElementChild) continue;
                for (const author of node.querySelectorAll(COMBINED_USER_SELECTOR)) {
                    if (needsProcessing(author)) pendingElements.add(author);
                }
            }
        }

        if (pendingElements.size > 0) {
            scheduleProcessing();
        }
    });

    observer.observe(document.body, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href', 'fill', 'alt', 'src', 'lang', 'datetime', 'data-testid']
    });

    // First paint stays synchronous. The first frame also establishes post identity.
    scanPage();
    scheduleContextRefresh();

    // Delayed scan after X loads
    const initialScanTimeout = setTimeout(() => scanPage(), 2000);

    return () => {
        navigation.stop();
        clearTimeout(initialScanTimeout);
        if (processTimeout !== null) clearTimeout(processTimeout);
        if (contextFrame !== null) cancelAnimationFrame(contextFrame);
        if (nameFrame !== null) cancelAnimationFrame(nameFrame);
        pendingElements.clear();
        pendingNameElements.clear();
        observer.disconnect();
    };
}

/**
 * Rebuilt app: mark roles under added nodes. A handle can also arrive as a text
 * change on an existing span, which completes an author group rendered earlier.
 * @param {MutationRecord[]} mutations
 */
function markAddedXWebRoles(mutations) {
    if (!isXWebApp()) return;
    const roots = [];
    for (const mutation of mutations) {
        if (mutation.type === 'childList') {
            for (const node of mutation.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) roots.push(node);
        } else if (mutation.type === 'characterData' && mutation.target.parentElement?.matches('span[dir="ltr"]')) {
            roots.push(mutation.target.parentElement);
        }
    }
    if (roots.length) markXWebRoles(roots);
}
