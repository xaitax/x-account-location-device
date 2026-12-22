/**
 * X serves two web apps on x.com while it rolls out its rebuild:
 * - the classic app (scripts from abs.twimg.com/responsive-web), whose data-testid
 *   markup X-Posed has always read;
 * - the rebuilt app (abs.twimg.com/x-web), which renders no test ids.
 * A page runs one of them for its whole life, and X decides per account which one
 * a reader gets. In the rebuilt app this module marks the parts X-Posed reads with
 * its own data-xp-* attributes. SELECTORS (constants.js) and the stylesheets list
 * both forms, so the observer, filters and CSS work in whichever app X serves.
 *
 * Structure observed first-hand in the signed-in rebuilt app (build f62c27b4, 2026-12-08;
 * author blocks in quote cards and on phones: build a51e8fb7, 2026-12-21).
 * Only simple selectors and tree walks are used here, never class names from X's
 * utility CSS, which change with any restyle.
 */
export const XP_ROLE = Object.freeze({
    /** A post's own <article>. A quoted post's nested article is not a post row. */
    POST: 'data-xp-post',
    /** A quoted-post card inside a post (the embedded frame or a nested quote). */
    QUOTE: 'data-xp-quote',
    /** The group holding an author's avatar, name, handle and time. */
    AUTHOR: 'data-xp-author',
    /** Set together with AUTHOR on a profile header's name and handle block. */
    PROFILE: 'data-xp-profile',
    /** A post's text, carrying X's detected language in its lang attribute. */
    TEXT: 'data-xp-text',
    /** The list row that frames a post. */
    CELL: 'data-xp-cell',
    /** A person row in lists, search, Who to follow, and Blocked or Muted accounts. */
    USER_CELL: 'data-xp-user-cell',
    /** The "@handle" link of a person row. The badge is drawn right after it (styles/badges.css). */
    HANDLE: 'data-xp-handle'
});

// X opens its profile hover card for anything inside this element, including
// content added to it (measured 2026-12-08). Badges therefore sit next to it.
const HOVER_ANCHOR = '[data-anchor-to-hovered-child]';
// The name line of a post's author block. Its id comes from React's useId and is the
// same with and without the hover card (recorded 2026-12-21).
const AUTHOR_LINE = '[id$="-author"]';
const STATUS_PATH = /^\/[A-Za-z0-9_]{1,15}\/status\/[1-9][0-9]{0,19}\/?$/;
const PROFILE_PATH = /^\/([A-Za-z0-9_]{1,15})\/?$/;
const HANDLE_TEXT = /^@([A-Za-z0-9_]{1,15})$/;
// X routes that are not accounts (the same list extractUsername uses).
const RESERVED_PATHS = new Set([
    'home', 'explore', 'notifications', 'messages', 'search', 'settings', 'i', 'compose'
]);
// X-Posed's own badge and placeholders are never part of X's layout.
const OWN_UI = '.x-info-badge, .x-flag-shimmer, .x-quote-placeholder, .x-related-placeholder';

/** The rebuilt app tags its root element with its build; the classic app does not. */
export function isXWebApp(doc = globalThis.document) {
    return doc?.documentElement?.hasAttribute?.('data-app-version') === true;
}

function setRole(element, role) {
    if (element && !element.hasAttribute(role)) element.setAttribute(role, '');
}

function inclusive(scope, selector) {
    const found = Array.from(scope.querySelectorAll(selector));
    if (scope.matches(selector)) found.unshift(scope);
    return found;
}

/**
 * The first "@handle" X renders in a scope. In the rebuilt app handles are
 * left-to-right spans; display names (even ones starting with "@") are not.
 * @returns {{node: Element, handle: string}|null}
 */
export function xwebHandleIn(scope) {
    for (const node of scope?.querySelectorAll?.('span[dir="ltr"]') || []) {
        if (node.closest(OWN_UI)) continue;
        const match = HANDLE_TEXT.exec(node.textContent.trim());
        if (match) return { node, handle: match[1] };
    }
    return null;
}

/** The display-name element of an author group, people row or profile header. */
export function xwebNameField(container) {
    if (!container) return null;
    if (container.hasAttribute(XP_ROLE.PROFILE)) return container.querySelector('h1');
    for (const field of container.querySelectorAll('div[dir="auto"]')) {
        const link = field.closest('a[href]');
        if (link && container.contains(link) && PROFILE_PATH.test(link.getAttribute('href') || '')) return field;
    }
    // A quote card links as a whole, so its author's name has no link of its own.
    if (container.hasAttribute(XP_ROLE.AUTHOR) && container.closest(`[${XP_ROLE.QUOTE}]`)) {
        return container.querySelector('div[dir="auto"]');
    }
    return null;
}

/**
 * A quoted author's block on a phone: the hidden avatar image, then name and handle.
 * Desktop wraps the same block in the hover card.
 */
function isQuoteAvatarBlock(element) {
    const [avatar, names, ...rest] = element.children;
    return rest.length === 0 && !!names && !!avatar?.matches('div[aria-hidden="true"]') &&
        avatar.children.length === 1 && avatar.children[0].tagName === 'IMG' && !!xwebHandleIn(names);
}

/** Whether an element is an author block (see authorBlocksOf). */
function isAuthorBlock(element) {
    return element.matches(HOVER_ANCHOR) || Array.from(element.children).some(child => child.matches(AUTHOR_LINE)) ||
        isQuoteAvatarBlock(element);
}

/**
 * The author blocks of a post and its quote cards: avatar, name and handle, each
 * followed by "· time". Desktop X wraps every block in its profile hover card. Phones
 * render the same blocks without it (issue #107): a post's block still holds X's
 * "-author" name line, and a quote's block starts with its hidden avatar.
 */
function authorBlocksOf(post) {
    const blocks = new Set(post.querySelectorAll(HOVER_ANCHOR));
    for (const line of post.querySelectorAll(AUTHOR_LINE)) {
        if (line.parentElement) blocks.add(line.parentElement);
    }
    for (const quote of post.querySelectorAll(`[${XP_ROLE.QUOTE}]`)) {
        for (const avatar of quote.querySelectorAll('div[aria-hidden="true"]')) {
            if (avatar.parentElement && isQuoteAvatarBlock(avatar.parentElement)) blocks.add(avatar.parentElement);
        }
    }
    return blocks;
}

function topPostOf(element) {
    let post = element.closest('article');
    for (let outer = post?.parentElement?.closest('article'); outer; outer = outer.parentElement?.closest('article')) {
        post = outer;
    }
    return post;
}

function markPost(post) {
    setRole(post, XP_ROLE.POST);
    setRole(post.closest('li'), XP_ROLE.CELL);
    for (const card of post.querySelectorAll('[role="link"][data-href]')) {
        if (STATUS_PATH.test(card.getAttribute('data-href'))) setRole(card, XP_ROLE.QUOTE);
    }
    for (const block of authorBlocksOf(post)) {
        // An author block holds the handle and a profile link. Quote cards link as a
        // whole, so a quoted author's block has no link of its own (2026-12-21).
        // Mentions in the post text are never authors.
        const text = block.closest('div[dir="auto"][lang]');
        if (block.parentElement && !(text && post.contains(text)) && xwebHandleIn(block) &&
            (block.querySelector('a[href]') || block.closest(`[${XP_ROLE.QUOTE}]`))) {
            setRole(block.parentElement, XP_ROLE.AUTHOR);
        }
    }
    for (const text of post.querySelectorAll('div[dir="auto"][lang]')) {
        if (!text.closest('a[href], button, [role="button"]')) setRole(text, XP_ROLE.TEXT);
    }
}

function markUserCell(cell) {
    if (cell.closest('article')) return;
    const match = PROFILE_PATH.exec(cell.getAttribute('data-href') || '');
    if (!match || RESERVED_PATHS.has(match[1].toLowerCase())) return;
    setRole(cell, XP_ROLE.USER_CELL);
    // One handle per row, so a re-rendered handle never leaves a second anchor behind.
    const handle = rowHandleOf(cell);
    for (const old of cell.querySelectorAll(`[${XP_ROLE.HANDLE}]`)) {
        if (old !== handle) old.removeAttribute(XP_ROLE.HANDLE);
    }
    if (handle) setRole(handle, XP_ROLE.HANDLE);
}

/** The part of a people row's handle line that holds "@handle", usually its link. */
function rowHandleOf(cell) {
    const found = xwebHandleIn(cell);
    const block = found && nameBlockOf(cell, found.node);
    if (!block) return null;
    let line = found.node;
    while (line.parentElement !== block) line = line.parentElement;
    let handle = found.node;
    while (handle !== line && handle.parentElement !== line) handle = handle.parentElement;
    return handle;
}

/** The profile header's block holding the h1 name and the plain-text handle. */
function markProfileHeaders(doc) {
    for (const heading of doc.querySelectorAll('h1')) {
        if (!heading.closest('main') || heading.closest('article, [role="dialog"], [role="link"]')) continue;
        let block = heading.parentElement;
        for (let depth = 0; block && depth < 4 && block.tagName !== 'MAIN'; depth++, block = block.parentElement) {
            const found = xwebHandleIn(block);
            if (!found) continue;
            if (!found.node.closest('a[href]')) {
                setRole(block, XP_ROLE.AUTHOR);
                setRole(block, XP_ROLE.PROFILE);
            }
            break;
        }
    }
}

/**
 * Mark the rebuilt app's roles under the given roots. A no-op in the classic app
 * and idempotent. Additions inside a post or a people row re-mark that whole
 * owner, so rows that X renders in parts still resolve their roles.
 * @param {Node|Iterable<Node>} [roots]
 * @returns {boolean} Whether this page runs the rebuilt app.
 */
export function markXWebRoles(roots = globalThis.document) {
    const doc = globalThis.document;
    if (!isXWebApp(doc)) return false;
    const owners = new Set();
    let checkProfile = false;
    for (const root of roots?.nodeType ? [roots] : Array.from(roots || [])) {
        const element = root?.nodeType === 9 ? root.body : root?.nodeType === 1 ? root : null;
        if (!element?.isConnected) continue;
        owners.add(topPostOf(element) || element.closest('[role="link"][data-href]') || element);
        if (!checkProfile && !element.closest('article') &&
            (element.closest('main') || element.querySelector('main'))) checkProfile = true;
    }
    for (const owner of owners) {
        for (const article of inclusive(owner, 'article')) {
            if (!article.parentElement?.closest('article')) markPost(article);
        }
        for (const cell of inclusive(owner, '[role="link"][data-href]')) markUserCell(cell);
    }
    if (checkProfile) markProfileHeaders(doc);
    return true;
}

/** The name block of a people row: the smallest part holding both name and handle. */
function nameBlockOf(cell, handleNode) {
    const nameField = xwebNameField(cell);
    if (!nameField) return null;
    for (let block = handleNode.parentElement; block && block !== cell; block = block.parentElement) {
        if (block.contains(nameField)) return block;
    }
    return null;
}

/**
 * Where a badge goes in the rebuilt app, always outside X's hover anchors:
 * - posts and quotes: after the author block, before "· time";
 * - profile header: right after the "@handle" text;
 * - people rows: after the name and handle block, which is X's hover trigger.
 *   The stylesheet then draws it right after the marked handle (see keepBadgeRoom).
 * @param {Element} container - An AUTHOR or USER_CELL element.
 * @returns {{target: Element, ref: Node|null}|null}
 */
export function xwebBadgeSlot(container) {
    if (!container) return null;
    const block = Array.from(container.children).find(isAuthorBlock);
    if (block) return { target: container, ref: block.nextSibling };
    const found = xwebHandleIn(container);
    if (!found) return null;
    if (container.hasAttribute(XP_ROLE.PROFILE)) {
        return { target: found.node.parentElement, ref: found.node.nextSibling };
    }
    if (container.hasAttribute(XP_ROLE.USER_CELL)) {
        const block = nameBlockOf(container, found.node);
        return block?.parentElement ? { target: block.parentElement, ref: block.nextSibling } : null;
    }
    return null;
}

let badgeRoomObserver = null;

/**
 * People rows draw their badge right after the handle, while the badge itself stays
 * outside X's hover trigger (styles/badges.css). The handle keeps room for it through
 * the badge's measured width, set on the badge's row as --xp-badge-room.
 * @param {Element} badge - A badge or loading marker just placed in a people row.
 */
export function keepBadgeRoom(badge) {
    if (typeof globalThis.ResizeObserver !== 'function') return;
    badgeRoomObserver ??= new globalThis.ResizeObserver(entries => {
        for (const { target, borderBoxSize } of entries) {
            if (!target.isConnected || !target.parentElement) {
                badgeRoomObserver.unobserve(target);
                continue;
            }
            const size = borderBoxSize?.[0]?.inlineSize;
            if (size > 0) target.parentElement.style.setProperty('--xp-badge-room', `${Math.ceil(size)}px`);
        }
    });
    badgeRoomObserver.observe(badge);
}

/** The handle shown by an author group, people row or profile header. */
export function xwebScreenName(container) {
    if (container?.hasAttribute?.(XP_ROLE.USER_CELL)) {
        const match = PROFILE_PATH.exec(container.getAttribute('data-href') || '');
        if (match && !RESERVED_PATHS.has(match[1].toLowerCase())) return match[1];
    }
    const anchor = container?.querySelector?.(HOVER_ANCHOR);
    return xwebHandleIn(anchor && container.contains(anchor) ? anchor : container)?.handle || null;
}

/** The signed-in account's profile link in the side navigation, in either app. */
export function viewerProfileLink(root = globalThis.document) {
    const classic = root?.querySelector?.('[data-testid="AppTabBar_Profile_Link"]');
    if (classic) return classic;
    for (const icon of root?.querySelectorAll?.('svg[data-icon="icon-person"]') || []) {
        const link = icon.closest('a[href]');
        if (link && link.closest('nav') && PROFILE_PATH.test(link.getAttribute('href') || '')) return link;
    }
    return null;
}

/** The signed-in handle from the side navigation, or null. */
export function viewerHandleFromNav(root = globalThis.document) {
    const match = PROFILE_PATH.exec(viewerProfileLink(root)?.getAttribute('href') || '');
    return match ? match[1] : null;
}
