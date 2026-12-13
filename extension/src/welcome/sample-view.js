/**
 * The setup guide's sample post: X-Posed's real badge and account card, fed with
 * the captured example account and shown in demo mode (no lookups, no writes).
 */
import { createBadge } from '../content/ui.js';
import { hovercard } from '../content/hovercard.js';
import { setProfile } from '../content/profile-cache.js';
import { normalizeAvatarUrl } from '../content/hovercard-avatar.js';
import { flagImage, deviceIcon, glyph } from '../content/icons.js';
import { profilePatchFromWire } from '../shared/profile-data.js';
import { getAccountVerification } from '../shared/account-verification.js';
import { DEFAULT_SETTINGS } from '../shared/constants.js';
import { getCountryCode } from '../shared/utils.js';
import { SAMPLE_ACCOUNT } from './sample-account.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
// X's own checkmark shape and colors, so the sample header reads like a post on X.
const X_CHECK = 'M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81c-.66-1.31-1.91-2.19-3.34-2.19s-2.67.88-3.33 2.19c-1.4-.46-2.91-.2-3.92.81s-1.26 2.52-.8 3.91c-1.31.67-2.2 1.91-2.2 3.34s.89 2.67 2.2 3.34c-.46 1.39-.21 2.9.8 3.91s2.52 1.26 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.68-.88 3.34-2.19c1.39.45 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34zm-11.71 4.2L6.8 12.46l1.41-1.42 2.26 2.26 4.8-5.23 1.47 1.36-6.2 6.77z';
const CHECK_COLORS = { blue: '#1d9bf0', gold: '#e2b719', grey: '#829aab' };

let seeded = false;

/** Counts and profile details come from the captured profile, as on X. */
function seedProfile() {
    if (seeded) return;
    seeded = true;
    const patch = profilePatchFromWire(SAMPLE_ACCOUNT.profile);
    if (patch) setProfile(SAMPLE_ACCOUNT.screenName, patch);
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function sampleCaption() {
    const date = new Date(`${SAMPLE_ACCOUNT.capturedAt}T12:00:00Z`);
    const month = date.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return `Example: @${SAMPLE_ACCOUNT.screenName}, as X reported it in ${month}`;
}

// Keep the sample and its legend in sync when X's flag images are unavailable.
function showSampleCountryCode(event) {
    event.currentTarget.replaceWith(element('span', 'guide-country-code', getCountryCode(SAMPLE_ACCOUNT.info.location)));
}

/** The legend shows the sample account's own flag and device icons. */
export function mountLegendIcons(list) {
    const info = SAMPLE_ACCOUNT.info;
    const icons = { flag: flagImage(info.location), device: deviceIcon(info.device, 18), warning: glyph('vpn', 18) };
    icons.flag?.addEventListener('error', showSampleCountryCode, { once: true });
    for (const [key, icon] of Object.entries(icons)) {
        const slot = list.querySelector(`[data-legend="${key}"] .guide-legend-icon`);
        if (slot && icon) slot.replaceChildren(icon);
    }
}

function avatar() {
    const initials = element('span', 'guide-avatar', SAMPLE_ACCOUNT.displayName.split(/\s+/).map(word => word[0]).join('').slice(0, 2));
    initials.setAttribute('aria-hidden', 'true');
    const url = normalizeAvatarUrl(SAMPLE_ACCOUNT.info?.meta?.avatarUrl);
    if (!url) return initials;
    const image = element('img', 'guide-avatar');
    image.alt = '';
    image.src = url;
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.replaceWith(initials), { once: true });
    return image;
}

/** X's checkmark beside the name, when the captured account is verified. */
function verifiedCheck(meta) {
    const verification = getAccountVerification(meta);
    if (!verification) return null;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'guide-post-check');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', verification.label);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', X_CHECK);
    path.setAttribute('fill', CHECK_COLORS[verification.tone] || CHECK_COLORS.blue);
    svg.append(path);
    return svg;
}

/** The affiliation badge X shows beside the name (for example X's own logo). */
function affiliationBadge(meta) {
    const url = meta?.affiliate?.badgeUrl;
    if (typeof url !== 'string' || !/^https:\/\/pbs\.twimg\.com\/[^\s"']+$/.test(url)) return null;
    const image = element('img', 'guide-post-affiliate');
    image.alt = '';
    image.title = meta.affiliate.name || '';
    image.src = url;
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.remove(), { once: true });
    return image;
}

function postedAt() {
    const created = Date.parse(SAMPLE_ACCOUNT.post?.createdAt || '');
    return Number.isFinite(created)
        ? new Date(created).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : '';
}

/**
 * Build the sample post inside `container` and attach the real badge.
 * Returns the badge and a way to open its account card without hovering.
 */
export function mountSamplePost(container, { onShareHint = () => {}, demoCard = null } = {}) {
    seedProfile();
    const { screenName, displayName, info, post } = SAMPLE_ACCOUNT;
    const article = element('article', 'guide-post');
    article.setAttribute('aria-label', `Sample post by ${displayName}`);
    const body = element('div', 'guide-post-body');
    const head = element('div', 'guide-post-head');
    head.append(element('span', 'guide-post-name', displayName));
    for (const badge of [verifiedCheck(info.meta), affiliationBadge(info.meta)]) if (badge) head.append(badge);
    head.append(element('span', 'guide-post-handle', `@${screenName}`));
    const date = postedAt();
    if (date) head.append(element('span', 'guide-post-time', `· ${date}`));
    createBadge(head, screenName, info, false, DEFAULT_SETTINGS, null, null, null, displayName, null,
        { target: head, ref: null }, { demo: true, onDemoShare: onShareHint, demoCard });
    const actions = element('div', 'guide-post-actions');
    actions.setAttribute('aria-hidden', 'true');
    actions.append(element('i'), element('i'), element('i'), element('i'));
    body.append(head, element('p', 'guide-post-text', post.text), actions);
    article.append(avatar(), body);
    container.replaceChildren(article);
    container.dataset.glow = 'true';
    const badge = head.querySelector('.x-info-badge');
    badge?.querySelector('.x-flag img')?.addEventListener('error', showSampleCountryCode, { once: true });
    return {
        badge,
        openCard() {
            if (badge?.isConnected) hovercard.show(badge, { screenName, displayName, info, clickToOpen: true, demo: true, demoCard });
        }
    };
}

export function closeSampleCard() {
    hovercard.hide();
}
