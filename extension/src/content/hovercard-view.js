/** Reusable hovercard DOM, positioning, formatting and focus-preserving updates. */
import { Z_INDEX, isRegion, observedAccountId } from '../shared/constants.js';
import { getAccountVerification } from '../shared/account-verification.js';
import { deviceIcon, flagImage } from './icons.js';
import { dialogIcon } from './dialog-icons.js';
import { getProfile } from './profile-cache.js';
import { renderDisplayName } from './display-name.js';

/**
 * Thousands-separated count, or null when we have no number.
 * @param {number|null|undefined} value
 * @returns {string|null}
 */
function formatCount(value) {
    if (!Number.isInteger(value) || value < 0) return null;
    try {
        return value.toLocaleString();
    } catch {
        return String(value);
    }
}

let compactCountFormatter;

/** Keep large statistics on one line while their exact totals remain accessible. */
function formatCompactCount(value) {
    if (!Number.isInteger(value) || value < 0) return null;
    if (value < 1000000) return formatCount(value);
    try {
        compactCountFormatter ||= new Intl.NumberFormat(undefined, {
            notation: 'compact', maximumFractionDigits: 1
        });
        return compactCountFormatter.format(value);
    } catch {
        return formatCount(value);
    }
}

export const CARD_ID = 'x-posed-hovercard';

function isSafeHttpsUrl(url) {
    return typeof url === 'string' && url.startsWith('https://');
}

function isTrustedTwimgUrl(url) {
    return isSafeHttpsUrl(url) && url.startsWith('https://pbs.twimg.com/');
}

function safeText(value, maxLen = 140) {
    if (value === null || value === undefined) return '';
    // eslint-disable-next-line no-control-regex
    return String(value).replace(/[\u0000-\u001F\u007F]/g, '').slice(0, maxLen);
}

function parseCreatedAt(createdAtStr) {
    if (!createdAtStr) return null;
    const d = new Date(createdAtStr);
    if (!Number.isNaN(d.getTime())) return d;

    // Fallback: try to extract year as a last resort.
    const m = String(createdAtStr).match(/\b(19\d{2}|20\d{2})\b/);
    if (m) {
        const year = Number(m[1]);
        const fallback = new Date(Date.UTC(year, 0, 1));
        return Number.isNaN(fallback.getTime()) ? null : fallback;
    }

    return null;
}

function yearsSince(date) {
    if (!date) return null;
    const ms = Date.now() - date.getTime();
    if (ms < 0) return 0;
    const years = ms / (365.25 * 24 * 60 * 60 * 1000);
    return Math.floor(years);
}

function formatShortDate(date) {
    if (!date) return '';
    try {
        // Use user locale but keep it compact.
        return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
    } catch {
        return date.toISOString().slice(0, 10);
    }
}

export function createEl(tag, className, text = null) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== null && text !== undefined) el.textContent = text;
    return el;
}

/** Keep snowflake IDs as strings: converting them to Number loses precision. */
function profileUrlForUserId(userId) {
    return typeof userId === 'string' && /^[1-9][0-9]{0,19}$/.test(userId)
        ? `https://x.com/i/user/${userId}` : null;
}

function createUserIdValue(userId) {
    const value = createEl('span', 'x-posed-user-id-value', safeText(userId, 40));
    const url = profileUrlForUserId(userId);
    if (!url) return value;

    const control = createEl('span', 'x-posed-user-id-control');
    control.dataset.xUserId = userId;
    const button = createEl('button', 'x-posed-user-id-copy');
    button.type = 'button';
    const icon = createEl('span', 'x-posed-user-id-icon');
    icon.setAttribute('aria-hidden', 'true');
    const status = createEl('span', 'x-posed-sr-only');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const fallback = createEl('a', 'x-posed-user-id-fallback x-posed-link', url);
    fallback.href = url;
    fallback.target = '_blank';
    fallback.rel = 'noreferrer noopener';
    fallback.title = 'Copy this link address manually';
    fallback.hidden = true;
    let pending = false;
    let resetTimer = null;
    const isCurrent = () => button.isConnected &&
        button.closest('.x-posed-user-id-control')?.dataset.xUserId === userId;
    const feedback = (message = '', success = false) => {
        button.removeAttribute('title');
        button.dataset.xTooltipHeading = message || 'Copy profile link';
        button.dataset.xTooltipDescription = success ? 'Paste it to share a link to this account.'
            : 'Copies a link based on this account’s permanent User ID. It still works if the handle changes.';
        button.setAttribute('aria-label', message || `Copy permanent profile link for user ID ${userId}`);
        button.classList.toggle('x-posed-user-id-copy--success', success);
        icon.replaceChildren(dialogIcon(success ? 'check' : 'copy', 13));
        status.textContent = message;
    };
    feedback();
    button.append(value, icon);
    control.append(button, status, fallback);
    button.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        if (pending) return;
        pending = true;
        clearTimeout(resetTimer);
        button.setAttribute('aria-busy', 'true');
        try {
            if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
            // Initiate inside the click gesture, without another lookup or await.
            await navigator.clipboard.writeText(url);
            if (!isCurrent()) return;
            fallback.hidden = true;
            feedback('Profile link copied', true);
            resetTimer = setTimeout(() => {
                if (isCurrent()) feedback();
            }, 1800);
        } catch {
            if (!isCurrent()) return;
            feedback('Could not copy. Copy the link below manually.');
            fallback.hidden = false;
        } finally {
            pending = false;
            button.removeAttribute('aria-busy');
        }
    });
    return control;
}

function createTag({ label, tone = 'neutral', title = '' }) {
    const tag = createEl('span', `x-posed-tag x-posed-tag-${tone}`);
    if (title) tag.title = safeText(title, 200);
    tag.append(dialogIcon(tone === 'neutral' ? 'shield' : 'verified', 13), document.createTextNode(safeText(label, 24)));
    return tag;
}

function createSignalValue(icon, text) {
    const value = createEl('span', 'x-posed-signal-value');
    value.appendChild(createEl('span', 'x-posed-signal-text', safeText(text, 80)));
    // A trailing, fixed-width rail keeps the flag and device aligned even when
    // their labels wrap to different lengths.
    const iconWrap = createEl('span', 'x-posed-signal-icon');
    iconWrap.setAttribute('aria-hidden', 'true');
    if (icon) iconWrap.appendChild(icon);
    value.appendChild(iconWrap);
    return value;
}

function createDateValue(date, ageYears = null) {
    const value = createEl('span', 'x-posed-date-value');
    const time = createEl('time', '', formatShortDate(date));
    time.dateTime = date.toISOString();
    value.appendChild(time);
    if (typeof ageYears === 'number') {
        const age = createEl('span', 'x-posed-account-age', `· ${ageYears}y`);
        age.setAttribute('aria-label', `${ageYears} ${ageYears === 1 ? 'year' : 'years'} old`);
        age.title = age.getAttribute('aria-label');
        value.appendChild(age);
    }
    return value;
}

export function setLocationWarningHelp(card, open) {
    const button = card?.querySelector('.x-posed-warning-why');
    const help = card?.querySelector('.x-posed-warning-help');
    if (!button || !help) return;
    button.setAttribute('aria-expanded', String(open));
    help.hidden = !open;
    if (!open) {
        delete button.dataset.pinned;
        return;
    }

    // Keep the explanation inside the card, outside its scrolling body so
    // short/partial cards cannot clip it. It never changes the notice's height.
    const cardRect = card.getBoundingClientRect();
    const warningRect = button.parentElement.getBoundingClientRect();
    help.style.removeProperty('max-height');
    const height = help.getBoundingClientRect().height;
    const roomAbove = Math.max(0, warningRect.top - cardRect.top - 14);
    const roomBelow = Math.max(0, card.clientHeight - (warningRect.bottom - cardRect.top) - 14);
    const above = height <= roomAbove || roomAbove >= roomBelow;
    help.dataset.placement = above ? 'above' : 'below';
    help.style.maxHeight = `${above ? roomAbove : roomBelow}px`;
    help.style.top = `${above
        ? warningRect.top - cardRect.top - help.getBoundingClientRect().height - 6
        : warningRect.bottom - cardRect.top + 6}px`;
    const helpRect = help.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const pointerX = Math.max(12, Math.min(helpRect.width - 12, buttonRect.left + buttonRect.width / 2 - helpRect.left));
    help.style.setProperty('--xp-help-pointer-x', `${pointerX}px`);
}

function createLocationWarning(card, helpParent = card) {
    const warning = createEl('div', 'x-posed-card-warning');
    const copy = createEl('span', 'x-posed-warning-copy', 'Location may be inaccurate');
    const button = createEl('button', 'x-posed-warning-why', 'Why?');
    button.type = 'button';
    button.setAttribute('aria-label', 'Why location may be inaccurate');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'x-posed-location-help');
    button.setAttribute('aria-describedby', 'x-posed-location-help');
    const help = createEl('div', 'x-posed-warning-help');
    help.appendChild(createEl('span', 'x-posed-warning-help-copy',
        'X’s partner flags possible VPN/proxy use. Internet providers can use proxies automatically. This is not proof of VPN use.'));
    help.id = 'x-posed-location-help';
    help.setAttribute('role', 'tooltip');
    help.hidden = true;

    let leaveTimer;
    const showHelp = () => {
        clearTimeout(leaveTimer);
        setLocationWarningHelp(card, true);
    };
    const hideUnlessReading = event => {
        if (button.dataset.pinned || document.activeElement === button ||
            button.contains(event.relatedTarget) || help.contains(event.relatedTarget)) return;
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => {
            if (warning.isConnected && !button.dataset.pinned && document.activeElement !== button) {
                setLocationWarningHelp(card, false);
            }
        }, 120);
    };
    button.addEventListener('mouseenter', showHelp);
    button.addEventListener('mouseleave', hideUnlessReading);
    help.addEventListener('mouseenter', () => clearTimeout(leaveTimer));
    help.addEventListener('mouseleave', hideUnlessReading);
    button.addEventListener('focus', () => {
        if (button.matches(':focus-visible')) showHelp();
    });
    button.addEventListener('blur', () => setLocationWarningHelp(card, false));
    button.addEventListener('click', () => {
        const open = !button.dataset.pinned;
        setLocationWarningHelp(card, open);
        if (open) button.dataset.pinned = 'true';
    });
    warning.append(dialogIcon('warn', 15), copy, button);
    helpParent.appendChild(help);
    return warning;
}

function createRow({ label, value, primary = false }) {
    let cls = 'x-posed-row';
    if (primary) cls += ' x-posed-row--primary';
    const row = createEl('div', cls);
    row.dataset.xCardKey = label;

    const left = createEl('div', 'x-posed-row-left');
    const labelEl = createEl('span', 'x-posed-row-label', label);
    left.appendChild(labelEl);

    const right = createEl('div', 'x-posed-row-right');
    if (value instanceof Node) {
        right.appendChild(value);
    } else {
        right.textContent = safeText(value, 160);
    }

    row.appendChild(left);
    row.appendChild(right);
    return row;
}

function ensureCard() {
    let card = document.getElementById(CARD_ID);
    if (card && card.isConnected) return card;

    card = createEl('div', 'x-posed-hovercard');
    card.id = CARD_ID;
    card.setAttribute('role', 'dialog');
    card.style.zIndex = String((Z_INDEX?.TOAST || 1000001) + 5);

    // Prevent the card from interfering with tweet clicks.
    card.addEventListener('click', e => {
        e.stopPropagation();
    });

    document.body.appendChild(card);
    return card;
}

export function positionCard(card, anchorEl) {
    // The no-hover layout is a bottom sheet. Leave its placement to CSS rather
    // than retaining desktop inline coordinates after a viewport change.
    if (window.matchMedia?.('(hover: none)').matches) {
        card.style.removeProperty('left');
        card.style.removeProperty('top');
        card.style.removeProperty('max-width');
        return;
    }
    const rect = anchorEl.getBoundingClientRect();
    // Adding a Hide filter can hide the anchor itself. Keep the open card in
    // place so its Remove action stays reachable, rather than jumping to (0,0).
    const previousPosition = rect.width === 0 && rect.height === 0 ? card.getBoundingClientRect() : null;

    // Desired placement: right of badge if possible; otherwise above/below.
    const margin = 10;
    // Issue #21: never let the inline max-width exceed the viewport, so the card
    // stays fully visible on narrow/mobile widths. Kept in sync with content.css
    // (.x-posed-hovercard width:340px / max-width:calc(100vw - 20px)).
    const maxWidth = Math.min(340, window.innerWidth - margin * 2);

    // Temporarily show to measure.
    card.style.left = '0px';
    card.style.top = '0px';
    card.style.maxWidth = `${maxWidth}px`;

    const cardRect = card.getBoundingClientRect();

    let left = previousPosition ? previousPosition.left : rect.right + margin;
    let top = previousPosition ? previousPosition.top : rect.top - 6;

    // Prefer flipping to the left of the badge if it would overflow the right edge.
    if (!previousPosition && left + cardRect.width > window.innerWidth - margin) {
        left = rect.left - cardRect.width - margin;
    }

    // No horizontal room either side: drop below the badge.
    if (!previousPosition && left < margin) {
        top = rect.bottom + margin;
    }

    // Clamp horizontally so the card is always fully on-screen (both edges).
    left = Math.min(left, window.innerWidth - cardRect.width - margin);
    left = Math.max(margin, left);

    // Flip above the badge if it would overflow the bottom edge, then clamp.
    if (!previousPosition && top + cardRect.height > window.innerHeight - margin) {
        top = rect.top - cardRect.height - margin;
    }
    top = Math.min(top, window.innerHeight - cardRect.height - margin);
    top = Math.max(margin, top);

    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
}

/**
 * Issue #14: turn an error response into a clear, distinct hovercard message.
 * A persistent auth failure (common with Firefox multi-account containers, where
 * the background's cookies don't match the container session) used to show a bare
 * "Authentication failed" on EVERY user's card, looking like a per-user data
 * result. Distinguish the cases so the text is actionable.
 */
export function describeHovercardError(response) {
    switch (response?.code) {
        case 'UNAUTHORIZED':
            return 'Couldn’t authenticate to X. If you use Firefox containers, open X in your default container (or reload x.com).';
        case 'NO_HEADERS':
            return 'Waiting to capture your X session. Scroll or reload x.com once, then hover again.';
        case 'RATE_LIMITED':
            return 'X rate limit reached. Try again in a moment.';
        case 'NOT_FOUND':
            return 'This account is unavailable.';
        case 'PARSE_ERROR':
            return 'X returned incomplete account details. Try again in a couple of minutes.';
        default:
            return response?.error || 'Failed to fetch details';
    }
}

/** Update only changed content; keep reading position, focus and live controls. */
function patchCardNode(current, next) {
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
        current.replaceWith(next);
        return next;
    }
    // Do not reload a displayed avatar on metadata-only refreshes, or retry a
    // failed URL on every patch. A changed URL gets its own load/error handlers.
    if (current.nodeType === Node.ELEMENT_NODE && current.classList.contains('x-posed-card-avatar')) {
        if (current.dataset.xAvatarUrl !== next.dataset.xAvatarUrl) {
            current.replaceWith(next);
            return next;
        }
        current.dataset.shape = next.dataset.shape;
        return current;
    }
    // Its explanation owns interaction state and listeners, not account data.
    if (current.nodeType === Node.ELEMENT_NODE && current.classList.contains('x-posed-card-warning')) return current;
    // The header exception control owns live membership, save state and focus.
    // Metadata refreshes render a placeholder, never a replacement control.
    if (current.nodeType === Node.ELEMENT_NODE && current.classList.contains('x-posed-allowlist-control')) return current;
    if (current.nodeType === Node.ELEMENT_NODE && current.classList.contains('x-posed-user-id-control')) {
        if (current.dataset.xUserId === next.dataset.xUserId) return current;
        // A genuinely changed ID needs fresh listeners and must not inherit an
        // earlier clipboard result. Same-ID enrichment keeps focus and feedback.
        current.dataset.xUserId = next.dataset.xUserId;
        current.replaceChildren(...Array.from(next.childNodes));
        return current;
    }
    if (current.isEqualNode(next)) return current;
    if (current.nodeType === Node.TEXT_NODE) {
        if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
        return current;
    }
    for (const attribute of Array.from(current.attributes)) {
        if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
    }
    for (const attribute of Array.from(next.attributes)) {
        if (current.getAttribute(attribute.name) !== attribute.value) {
            current.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
        }
    }
    const key = node => node.nodeType === Node.ELEMENT_NODE
        ? `${node.nodeName}:${node.dataset?.xCardKey || node.getAttribute('class')?.split(' ')[0] || ''}` : node.nodeName;
    const previous = Array.from(current.childNodes);
    const used = new Set();
    let cursor = current.firstChild;
    for (const desired of Array.from(next.childNodes)) {
        const match = previous.find(node => !used.has(node) && key(node) === key(desired));
        const atCursor = match === cursor;
        const node = match ? patchCardNode(match, desired) : desired;
        if (match) used.add(match);
        // Recursive patches may replace the matched node (for example a new
        // avatar URL). Its old reference is no longer a valid insertion point.
        if (atCursor) cursor = node;
        if (node !== cursor) current.insertBefore(node, cursor);
        cursor = node.nextSibling;
    }
    for (const node of previous) if (!used.has(node) && node.parentNode === current) node.remove();
    return current;
}

export function buildCardContent({ screenName, displayName = '', displayNamePresentation = null, fallbackName = '', info, avatar = null, loading = false, errorText = '', allowlistControl = null, allowlistStatus = null, imageControl = null, quickFilterControl = null, onClose, update = false }) {
    const card = ensureCard();
    const focusedElement = card.contains(document.activeElement) ? document.activeElement : null;
    const focusedClose = focusedElement?.classList.contains('x-posed-card-close');
    const focusedLink = focusedElement?.classList.contains('x-posed-link');
    const focusedBody = focusedElement?.classList.contains('x-posed-card-body');
    const focusedWarning = focusedElement?.classList.contains('x-posed-warning-why');
    const focusedUserId = focusedElement?.classList.contains('x-posed-user-id-copy');
    const accountKey = String(screenName || '').toLowerCase();
    const scrollTop = card.dataset.xScreenName === accountKey
        ? card.querySelector('.x-posed-card-body')?.scrollTop || 0 : 0;
    const patch = update && card.dataset.xScreenName === accountKey && card.querySelector('.x-posed-card-body');
    const rendered = patch ? createEl('div') : card;
    card.dataset.xScreenName = accountKey;
    if (!patch) card.replaceChildren();
    card.setAttribute('aria-label', `Account details for @${safeText(screenName, 20)}`);

    const meta = info?.meta || {};

    // Header
    const header = createEl('div', 'x-posed-card-header');

    // Prefer the avatar already owned by this author on X. Image loading never
    // holds up the card or adds another account lookup.
    if (avatar?.url) {
        const picture = createEl('img', 'x-posed-card-avatar');
        picture.alt = '';
        picture.width = 48;
        picture.height = 48;
        picture.decoding = 'async';
        picture.referrerPolicy = 'no-referrer';
        picture.draggable = false;
        picture.dataset.shape = avatar.shape === 'square' ? 'square' : 'circle';
        picture.dataset.xAvatarUrl = avatar.url;
        picture.addEventListener('error', () => {
            picture.hidden = true;
            picture.closest('.x-posed-card-header')?.removeAttribute('data-has-avatar');
        });
        header.dataset.hasAvatar = 'true';
        header.appendChild(picture);
    }
    const titleWrap = createEl('div', 'x-posed-title');
    const nameLine = createEl('div', 'x-posed-name-line');
    const nameEl = createEl('span', 'x-posed-name');
    renderDisplayName(nameEl, displayName || meta.name || fallbackName || screenName, displayNamePresentation);
    const handleEl = createEl('span', 'x-posed-handle', `@${safeText(screenName, 20)}`);
    handleEl.title = handleEl.textContent;
    const handleLine = createEl('div', 'x-posed-handle-line');
    handleLine.appendChild(handleEl);
    const exceptionControl = allowlistControl || (patch && card.querySelector('.x-posed-allowlist-control')
        ? createEl('div', 'x-posed-allowlist-control') : null);
    nameLine.appendChild(nameEl);

    // Business/Government take precedence: X also marks some gold accounts
    // is_blue_verified, so that flag alone does not identify the checkmark color.
    const verificationInfo = getAccountVerification(meta);
    if (verificationInfo) {
        const verification = createEl('span', 'x-posed-inline-verification');
        verification.dataset.verification = verificationInfo.type;
        verification.setAttribute('role', 'img');
        verification.setAttribute('aria-label', verificationInfo.label);
        verification.title = verificationInfo.title;
        verification.appendChild(dialogIcon('verified', 18));
        nameLine.appendChild(verification);
    }

    // Less common account statuses still keep their explicit labels.
    const tags = createEl('div', 'x-posed-tags');
    if (meta.identityVerified) {
        tags.appendChild(createTag({ label: 'Identity verified', tone: 'green', title: 'Identity verified' }));
    }
    if (meta.protected) {
        tags.appendChild(createTag({ label: 'Protected', tone: 'neutral', title: 'Protected account' }));
    }

    const aff = meta.affiliate;

    titleWrap.appendChild(nameLine);
    titleWrap.appendChild(handleLine);
    if (tags.childNodes.length > 0) titleWrap.appendChild(tags);

    header.appendChild(titleWrap);
    const headerActions = createEl('div', 'x-posed-header-actions');
    if (exceptionControl) headerActions.appendChild(exceptionControl);
    const closeButton = createEl('button', 'x-posed-card-close');
    closeButton.type = 'button';
    closeButton.setAttribute('aria-label', 'Close account details');
    closeButton.title = 'Close account details';
    closeButton.appendChild(dialogIcon('close', 16));
    closeButton.addEventListener('click', onClose);
    headerActions.appendChild(closeButton);
    header.appendChild(headerActions);

    // Body
    const body = createEl('div', 'x-posed-card-body');
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', 'Account information');

    // Keep known location and connection details visible even when richer
    // account metadata is unavailable.
    const signals = createEl('div', 'x-posed-card-signals');
    if (info?.location) {
        signals.appendChild(createRow({
            label: 'Location',
            value: createSignalValue(flagImage(info.location) || dialogIcon(isRegion(info.location) ? 'map' : 'globe', 18), info.location),
            primary: true
        }));
    }

    if (info?.device) {
        signals.appendChild(createRow({
            label: 'Connected via',
            value: createSignalValue(deviceIcon(info.device, 18), info.device),
            primary: true
        }));
    }
    if (signals.childNodes.length) body.appendChild(signals);

    if (info?.locationAccurate === false) {
        body.appendChild(createLocationWarning(card, rendered));
    }

    // Activity counts, harvested from the profile data X already ships
    // with its own timeline responses. No lookup was spent to show these, and they are
    // simply absent for an account we have not seen in a response yet.
    const profile = getProfile(screenName);
    if (profile) {
        const stats = createEl('div', 'x-posed-card-stats');
        stats.setAttribute('role', 'group');
        stats.setAttribute('aria-label', 'Account activity');
        const values = [
            { label: 'Followers', value: profile.followers },
            { label: 'Following', value: profile.following },
            { label: 'Posts', value: profile.tweets },
            { label: 'Media', value: profile.media }
        ];
        for (const { label, value } of values) {
            const exactCount = formatCount(value);
            if (exactCount === null) continue;
            const stat = createEl('div', 'x-posed-stat');
            stat.dataset.xCardKey = label;
            stat.title = `${exactCount} ${label}`;
            stat.setAttribute('role', 'group');
            stat.setAttribute('aria-label', stat.title);
            const number = createEl('span', 'x-posed-stat-value', formatCompactCount(value));
            number.title = exactCount;
            number.setAttribute('aria-label', exactCount);
            stat.append(number, createEl('span', 'x-posed-stat-label', label));
            stats.appendChild(stat);
        }
        if (stats.childNodes.length) {
            stats.dataset.count = String(stats.childNodes.length);
            body.appendChild(stats);
        }
    }

    const metadata = createEl('div', 'x-posed-card-metadata');
    const createdAt = parseCreatedAt(meta.createdAt);
    const ageYears = yearsSince(createdAt);
    if (createdAt) {
        metadata.appendChild(createRow({ label: 'Created', value: createDateValue(createdAt, ageYears) }));
    }

    // Verified since
    if (typeof meta.verifiedSinceMsec === 'number' && meta.verifiedSinceMsec > 0) {
        const d = new Date(meta.verifiedSinceMsec);
        if (!Number.isNaN(d.getTime())) {
            metadata.appendChild(createRow({ label: 'Verified since', value: createDateValue(d) }));
        }
    }

    if (typeof meta.usernameChanges === 'number') {
        metadata.appendChild(createRow({ label: 'Handle changes', value: String(meta.usernameChanges) }));
    }

    if (aff?.name || meta.affiliateUsername) {
        const content = document.createElement('span');

        if (aff?.badgeUrl && isTrustedTwimgUrl(aff.badgeUrl)) {
            const badgeImg = document.createElement('img');
            badgeImg.className = 'x-posed-affiliate-badge';
            badgeImg.src = aff.badgeUrl;
            badgeImg.alt = '';
            badgeImg.loading = 'lazy';
            badgeImg.referrerPolicy = 'no-referrer';
            content.appendChild(badgeImg);
        }

        const label = safeText(aff?.name || meta.affiliateUsername, 60);

        // Link the affiliation NAME itself when a URL is present (no separate arrow).
        if (aff?.url && isSafeHttpsUrl(aff.url)) {
            const link = document.createElement('a');
            link.className = 'x-posed-link';
            link.href = aff.url;
            link.target = '_blank';
            link.rel = 'noreferrer noopener';
            link.textContent = label;
            content.appendChild(link);
        } else {
            content.appendChild(document.createTextNode(label));
        }

        metadata.appendChild(createRow({ label: 'Affiliation', value: content }));
    }

    // Keep this technical, stable identifier last, apart from account history.
    const accountId = observedAccountId(info, profile);
    if (accountId) {
        const identifier = createRow({ label: 'User ID', value: createUserIdValue(accountId) });
        identifier.classList.add('x-posed-row--identifier');
        metadata.appendChild(identifier);
    }
    if (metadata.childNodes.length) {
        metadata.setAttribute('role', 'group');
        metadata.setAttribute('aria-label', 'Account details');
        metadata.prepend(createEl('div', 'x-posed-metadata-heading', 'Account details'));
        body.appendChild(metadata);
    }

    // Intentionally omit `profileImageShape` ("Avatar") and `learnMoreUrl` rows:
    // they add noise without providing actionable signal.

    if (errorText) {
        const error = createEl('div', 'x-posed-card-status x-posed-card-status--error', safeText(errorText, 240));
        error.setAttribute('role', 'status');
        body.appendChild(error);
    } else if (loading) {
        const status = createEl('div', 'x-posed-card-status', 'Fetching account details…');
        status.setAttribute('role', 'status');
        body.appendChild(status);
    }

    // Empty states
    if (body.childNodes.length === 0) {
        body.appendChild(createEl('div', 'x-posed-empty', 'No extra account metadata available.'));
    }

    rendered.appendChild(header);
    rendered.appendChild(body);
    if (!patch && (allowlistControl || imageControl || quickFilterControl)) {
        const footer = createEl('div', 'x-posed-card-actions');
        const actionRow = createEl('div', 'x-posed-card-action-row');
        if (quickFilterControl) actionRow.appendChild(quickFilterControl.element);
        if (imageControl) actionRow.appendChild(imageControl.element);
        const sectionCount = Number(!!quickFilterControl) + Number(!!imageControl);
        if (sectionCount) {
            actionRow.dataset.count = String(sectionCount);
            actionRow.style.setProperty('--xp-card-section-count', String(sectionCount));
            footer.appendChild(actionRow);
        }
        // Feedback stays below both sections without interrupting their action rows.
        if (quickFilterControl) footer.appendChild(quickFilterControl.status);
        if (allowlistStatus) footer.appendChild(allowlistStatus);
        if (imageControl) footer.appendChild(imageControl.status);
        card.appendChild(footer);
    }
    if (patch) {
        patchCardNode(card.querySelector('.x-posed-card-header'), header);
        patchCardNode(card.querySelector('.x-posed-card-body'), body);
        const help = card.querySelector('.x-posed-warning-help');
        if (info?.locationAccurate !== false) help?.remove();
        else if (!help) card.appendChild(rendered.querySelector('.x-posed-warning-help'));
    }
    const liveHeader = card.querySelector('.x-posed-card-header');
    const liveAvatar = liveHeader.querySelector('.x-posed-card-avatar');
    // Populate only the final live image, not a detached patch candidate. This
    // avoids even starting another image load when its URL has not changed.
    if (liveAvatar && liveAvatar.getAttribute('src') !== liveAvatar.dataset.xAvatarUrl) {
        liveAvatar.src = liveAvatar.dataset.xAvatarUrl;
    }
    if (liveAvatar && !liveAvatar.hidden) liveHeader.dataset.hasAvatar = 'true';
    else liveHeader.removeAttribute('data-has-avatar');
    const liveBody = card.querySelector('.x-posed-card-body');
    liveBody.scrollTop = scrollTop;
    // Refreshing metadata must not drop keyboard focus while someone is reading
    // the card or using its account exception control.
    if (focusedElement?.isConnected) focusedElement.focus({ preventScroll: true });
    else if (focusedClose) card.querySelector('.x-posed-card-close').focus({ preventScroll: true });
    else if (focusedBody) liveBody.focus({ preventScroll: true });
    else if (focusedUserId) (card.querySelector('.x-posed-user-id-copy') || card.querySelector('.x-posed-card-close')).focus({ preventScroll: true });
    else if (focusedWarning) (card.querySelector('.x-posed-warning-why') || card.querySelector('.x-posed-card-close')).focus({ preventScroll: true });
    else if (focusedLink) (card.querySelector('.x-posed-link') || card.querySelector('.x-posed-card-close')).focus({ preventScroll: true });
    return card;
}
