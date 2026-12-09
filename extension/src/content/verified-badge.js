/**
 * The checkmark X draws next to an account's name: blue (Premium), gold (business)
 * or grey (government and multilateral accounts, and some individuals:
 * https://help.x.com/en/using-x/grey-checkmark). The grey variant was observed in
 * user-supplied X HTML (2026-09-12), the rebuilt app's icons on 2026-12-08.
 *
 * Deliberately a rendered-badge detector, not a classification from account text
 * or an undocumented API field. Only the account's own header counts, never a
 * quoted account's check, an affiliation badge, post text or X-Posed's own badge.
 * Unknown badge variants are checkmarks, but not grey ones.
 */
import { SELECTORS } from '../shared/constants.js';
import { XP_ROLE } from '../shared/x-layout.js';

const CLASSIC_BADGE = 'svg[data-testid="icon-verified"]';
const CLASSIC_GOVERNMENT_FILL = '#829aab';
// The rebuilt app draws named icons: #icon-verified-premium-color, -business-color
// and -government-color.
const XWEB_BADGE = 'use[href^="#icon-verified"]';
const XWEB_GOVERNMENT_ICON = '#icon-verified-government-color';
const XWEB_OWNERS = `[${XP_ROLE.AUTHOR}], [${XP_ROLE.USER_CELL}]`;
const NOT_OWN_CLASSIC = 'div[role="link"][tabindex="0"], .x-info-badge, [data-testid="tweetText"], [data-testid="Tweet-User-Avatar"]';
export const VERIFIED_BADGE_SELECTOR = `${CLASSIC_BADGE}, ${XWEB_BADGE}`;

/** The checkmarks in this account's own header. */
function ownBadges(element) {
    if (!element?.matches) return [];
    const xwebOwner = element.closest(XWEB_OWNERS);
    if (xwebOwner) {
        return [...xwebOwner.querySelectorAll(XWEB_BADGE)].filter(icon =>
            icon.closest(XWEB_OWNERS) === xwebOwner && !icon.closest(`.x-info-badge, [${XP_ROLE.TEXT}]`));
    }
    const ownHeader = element.matches(SELECTORS.USERNAME) ? element
        : element.closest(SELECTORS.USERNAME) ||
            (element.matches(SELECTORS.USER_CELL) ? element.querySelector(SELECTORS.USERNAME) : null);
    if (!ownHeader) return [];
    return [...ownHeader.querySelectorAll(CLASSIC_BADGE)].filter(badge => {
        if (badge.closest(SELECTORS.USERNAME) !== ownHeader) return false;
        // Affiliation badges and extension content aren't the author's own
        // verification, even when they happen to sit next to the name.
        for (let parent = badge.parentElement; parent; parent = parent.parentElement) {
            if (parent === ownHeader) return true;
            if (parent.matches(NOT_OWN_CLASSIC)) return false;
        }
        return false;
    });
}

function isGovernmentBadge(badge) {
    if (badge.matches(XWEB_BADGE)) return badge.getAttribute('href') === XWEB_GOVERNMENT_ICON;
    return [...badge.querySelectorAll('path[fill]')].some(path => path.closest('svg') === badge &&
        (path.getAttribute('fill') || '').trim().toLowerCase() === CLASSIC_GOVERNMENT_FILL);
}

/** Any checkmark next to this account's name: blue, gold or grey. */
export function hasVerifiedBadge(element) {
    return ownBadges(element).length > 0;
}

/** The grey checkmark next to this account's name. */
export function hasGovernmentBadge(element) {
    return ownBadges(element).some(isGovernmentBadge);
}
