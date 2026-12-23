/** Keep X's own header and text in place while CSS trims the rest of the post. */
import { SELECTORS } from '../shared/constants.js';
import { extractUsername } from '../shared/utils.js';
import { quoteCardOf } from './post-identity.js';

const PART = 'data-x-collapse-part';
const PREVIEW = 'data-x-collapse-preview';
const markedParts = new WeakMap();
const toolbars = new WeakMap();
const AVATAR = '[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container-"]';

function ownedParts(root) {
    const article = root.closest(SELECTORS.TWEET);
    const quote = root === article ? null : root;
    const owns = node => !!article && node.closest(SELECTORS.TWEET) === article && quoteCardOf(node, article) === quote;
    return { owns, find: selector => [...root.querySelectorAll(selector)].find(owns) };
}

/** Reserve the same right-hand space even when X's native menu comes back. */
export function reserveCollapseToggle(root) {
    const { find } = ownedParts(root);
    const author = find(SELECTORS.POST_AUTHOR);
    const text = find(SELECTORS.TWEET_TEXT);
    const menu = find('[data-testid="caret"], button[aria-label="More"], [role="button"][aria-label="More"]');
    let toolbar = author;
    for (let node = author?.parentElement; node && node !== root; node = node.parentElement) {
        if (text && node.contains(text)) break;
        if (menu && node.contains(menu)) {
            toolbar = node;
            break;
        }
    }
    if (toolbars.get(root) !== toolbar) {
        clearCollapseToggleSpace(root);
        toolbar?.setAttribute('data-x-collapse-toolbar', '');
        if (toolbar) toolbars.set(root, toolbar);
    }
}

export function clearCollapseToggleSpace(root) {
    toolbars.get(root)?.removeAttribute('data-x-collapse-toolbar');
    toolbars.delete(root);
}

export function syncCollapsePreview(root) {
    const { owns, find } = ownedParts(root);
    const author = find(SELECTORS.POST_AUTHOR);
    const text = find(SELECTORS.TWEET_TEXT);
    let avatar = find(AVATAR);

    // The rebuilt layout can place the profile image outside its author group.
    // Only keep a profile image that links to the same author.
    if (!avatar && author && !author.querySelector('img[src*="/profile_images/"], img[src*="/default_profile_images/"]')) {
        const handle = extractUsername(author)?.toLowerCase();
        if (handle) {
            for (const image of root.querySelectorAll('img[src*="/profile_images/"], img[src*="/default_profile_images/"]')) {
                const link = image.closest('a[href]');
                const path = link?.getAttribute('href')?.toLowerCase().replace(/\/$/, '');
                if (path === '/' + handle && owns(image) && !text?.contains(link)) {
                    avatar = link;
                    break;
                }
            }
        }
    }

    const next = new Map();
    for (const [node, role] of [[author, 'header'], [avatar, 'avatar'], [text, 'text']]) {
        if (!node || (node !== author && author?.contains(node))) continue;
        next.set(node, role);
        for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
            if (!next.has(parent)) next.set(parent, 'path');
        }
    }
    for (const node of markedParts.get(root)?.keys() || []) {
        if (!next.has(node)) node.removeAttribute(PART);
    }
    for (const [node, role] of next) {
        if (node.getAttribute(PART) !== role) node.setAttribute(PART, role);
    }
    markedParts.set(root, next);
    root.toggleAttribute(PREVIEW, true);
}

export function clearCollapsePreview(root) {
    if (!root) return;
    for (const node of markedParts.get(root)?.keys() || []) node.removeAttribute(PART);
    markedParts.delete(root);
    root.removeAttribute(PREVIEW);
}
