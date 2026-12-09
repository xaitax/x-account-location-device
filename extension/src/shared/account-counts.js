/**
 * Account rules use visible names, profile data or account data already observed
 * locally. Each saved value is a whole number; zero turns a rule off. Most rules are
 * minimums; `below` rules match values under the limit, like accounts newer than N days,
 * and `flag` rules are simply on (1) or off (0).
 */
export const ACCOUNT_COUNT_FILTERS = Object.freeze([
    {
        key: 'minFollowing', profileField: 'following', label: 'Following',
        presets: Object.freeze([1000, 2500, 5000, 10000]), suggested: 5000, reason: 'following',
        max: Number.MAX_SAFE_INTEGER, requiresProfile: true
    },
    {
        key: 'minPosts', profileField: 'tweets', label: 'Total posts',
        presets: Object.freeze([25000, 50000, 100000, 250000]), suggested: 100000, reason: 'posts',
        max: Number.MAX_SAFE_INTEGER, requiresProfile: true
    },
    {
        key: 'minHandleDigits', profileField: null, label: 'Digits in handle',
        presets: Object.freeze([]), suggested: 5, reason: 'handleDigits', max: 15, requiresProfile: false
    },
    {
        key: 'minDisplayNameDigits', profileField: null, label: 'Digits in display name',
        presets: Object.freeze([]), suggested: 5, reason: 'displayNameDigits', max: 50, requiresProfile: false
    },
    {
        // Days since X's join date (#90). The account data behind every badge has it,
        // and so does the classic design's timeline data, so profile details are optional.
        key: 'maxAccountAgeDays', profileField: 'createdAt', label: 'Account age',
        presets: Object.freeze([7, 30, 90, 365]), suggested: 30, reason: 'accountAge',
        max: 7300, requiresProfile: false, below: true
    },
    {
        // X's default picture (#56): an on/off rule saved as 1 or 0. The measured value
        // is 1 for a default picture, so the usual minimum of 1 matches it.
        key: 'defaultAvatar', profileField: 'defaultAvatar', label: 'Default profile picture',
        presets: Object.freeze([]), suggested: 1, reason: 'defaultAvatar',
        max: 1, requiresProfile: false, flag: true
    }
].map(Object.freeze));

const DAY_MS = 24 * 60 * 60 * 1000;
// X opened in March 2006. Earlier or far-future dates are malformed, not accounts.
export const EARLIEST_JOIN_MS = Date.UTC(2006, 0, 1);
const CLOCK_SKEW_MS = DAY_MS;

/** Zero disables a rule. Positive thresholds must be exact, nonnegative integers. */
export function isAccountCountThreshold(value, max = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** Count all ASCII digits in a valid X handle; malformed or missing handles are unknown. */
export function countHandleDigits(screenName) {
    if (typeof screenName !== 'string' || screenName.length < 1 || screenName.length > 15 ||
        /[^a-zA-Z0-9_]/.test(screenName)) return undefined;
    return (screenName.match(/[0-9]/g) || []).length;
}

/** Count decimal digits only, without converting superscripts or other numeric symbols. */
export function countDisplayNameDigits(text) {
    if (typeof text !== 'string' || text.length === 0 || text.length > 4096) return undefined;
    return (text.match(/\p{Decimal_Number}/gu) || []).length;
}

/** A join time in milliseconds, from X's date text or a number; malformed dates are unknown. */
export function joinTime(value, now = Date.now()) {
    const time = typeof value === 'number' ? value : typeof value === 'string' && value ? Date.parse(value) : NaN;
    return Number.isSafeInteger(time) && time >= EARLIEST_JOIN_MS && time <= now + CLOCK_SKEW_MS ? time : undefined;
}

/** Whole days since the account joined X. */
export function accountAgeDays(createdAt, now = Date.now()) {
    const time = joinTime(createdAt, now);
    return time === undefined ? undefined : Math.max(0, Math.floor((now - time) / DAY_MS));
}

/** X serves its default profile picture from one fixed place for every account. */
export function isDefaultAvatarUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    try {
        const { protocol, hostname, pathname } = new URL(url);
        return protocol === 'https:' && hostname === 'abs.twimg.com' && pathname.startsWith('/sticky/default_profile_images/');
    } catch {
        return false;
    }
}

/** The observed value a rule compares, or undefined when it is not known. */
export function measureAccountRule(rule, { screenName, profile, displayName, info, now = Date.now() } = {}) {
    if (rule.key === 'minHandleDigits') return countHandleDigits(screenName);
    if (rule.key === 'minDisplayNameDigits') return typeof displayName === 'string' ? countDisplayNameDigits(displayName) : undefined;
    // X's timeline data is the freshest; the account lookup's copy covers the rest.
    if (rule.key === 'maxAccountAgeDays') return accountAgeDays(profile?.createdAt ?? info?.meta?.createdAt, now);
    if (rule.key === 'defaultAvatar') {
        if (typeof profile?.defaultAvatar === 'boolean') return Number(profile.defaultAvatar);
        const url = info?.meta?.avatarUrl;
        return typeof url === 'string' && url ? Number(isDefaultAvatarUrl(url)) : undefined;
    }
    return rule.requiresProfile ? profile?.[rule.profileField] : undefined;
}

/** Unknown/invalid observations never match. Minimums are inclusive; `below` limits are not. */
export function matchesAccountCount(count, threshold, rule = null) {
    if (!isAccountCountThreshold(threshold) || threshold === 0 || !isAccountCountThreshold(count)) return false;
    return rule?.below === true ? count < threshold : count >= threshold;
}
