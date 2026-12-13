const hasText = value => typeof value === 'string' && value.trim().length > 0;
const signal = value => typeof value === 'string' ? value.trim() || null : value ?? null;

/** An empty response or a negative affiliation flag alone cannot identify an account. */
export function hasAccountData(value) {
    if (!value || typeof value !== 'object') return false;
    const { location = null, device = null, meta } = value;
    if (location !== null && typeof location !== 'string') return false;
    if (device !== null && typeof device !== 'string') return false;
    return hasText(location) || hasText(device) || hasText(meta?.restId) || hasText(meta?.name) ||
        hasText(meta?.avatarUrl) || hasText(meta?.createdAt) || hasText(meta?.affiliate?.name) ||
        hasText(meta?.affiliateUsername) || (Number.isInteger(meta?.usernameChanges) && meta.usernameChanges >= 0);
}

function invalidResponse() {
    return Object.assign(new Error('No usable account data returned'), { code: 'PARSE_ERROR' });
}

/** Pure AboutAccountQuery projection shared by the background and bundled page script. */
export class AccountResponseMismatchError extends Error {
    constructor(returnedScreenName, requestedScreenName) {
        super(`Returned @${returnedScreenName} does not match requested @${requestedScreenName}`);
        this.code = 'NOT_FOUND';
    }
}

/**
 * Read the common filtering fields once. The page fallback intentionally omits
 * hovercard-only fields; callers retain their own transport/error classification.
 */
export function parseAccountResponse(data, requestedScreenName = null, { fullMetadata = true } = {}) {
    const user = data?.data?.user_result_by_screen_name?.result;
    const profile = user?.about_profile;

    const location = signal(profile?.account_based_in);
    const device = signal(profile?.source);
    if (user?.__typename === 'UserUnavailable') {
        throw Object.assign(new Error('Account unavailable'), { code: 'NOT_FOUND' });
    }
    if (!user || (data.errors?.length && !location && !device)) throw invalidResponse();

    // Never attach one account's observation to another. Missing handles retain
    // the existing permissive behavior for otherwise usable X responses.
    const returnedScreenName = user?.core?.screen_name || null;
    if (returnedScreenName && typeof returnedScreenName !== 'string') throw invalidResponse();
    if (requestedScreenName && returnedScreenName &&
        returnedScreenName.toLowerCase() !== requestedScreenName.toLowerCase()) {
        throw new AccountResponseMismatchError(returnedScreenName, requestedScreenName);
    }

    // Prefer the organization label, falling back to X's identity-profile label.
    const label = user?.affiliates_highlighted_label?.label ||
        user?.identity_profile_labels_highlighted_label?.label || null;
    const affiliate = label?.description ? {
        name: label.description,
        badgeUrl: label?.badge?.url || null,
        url: label?.url?.url || null,
        type: label?.userLabelType || label?.userLabelDisplayType || null
    } : null;

    let usernameChanges = null;
    const rawChanges = profile?.username_changes?.count;
    if (rawChanges !== null && rawChanges !== undefined) {
        const parsed = Number.parseInt(String(rawChanges), 10);
        if (!Number.isNaN(parsed)) usernameChanges = parsed;
    }

    const meta = {
        name: user?.core?.name || null,
        avatarUrl: user?.avatar?.image_url || null,
        createdAt: user?.core?.created_at || null,
        restId: user?.rest_id || null,
        // Presence, even when null, marks affiliation as checked. Do not omit it.
        affiliateUsername: profile?.affiliate_username || null,
        affiliate,
        usernameChanges
    };

    if (fullMetadata) {
        const rawVerifiedType = user?.verification?.verified_type;
        const normalizedVerifiedType = typeof rawVerifiedType === 'string'
            ? rawVerifiedType.trim().toLowerCase() : null;
        // Business/Government describe the checkmark, independently of X's
        // is_blue_verified boolean. Unknown values must not guess a badge color.
        const verifiedType = ['business', 'government', 'blue'].includes(normalizedVerifiedType)
            ? normalizedVerifiedType : null;
        let verifiedSinceMsec = null;
        const rawVerifiedSince = user?.verification_info?.reason?.verified_since_msec;
        if (rawVerifiedSince !== null && rawVerifiedSince !== undefined) {
            const parsed = Number.parseInt(String(rawVerifiedSince), 10);
            if (!Number.isNaN(parsed) && parsed > 0) verifiedSinceMsec = parsed;
        }

        Object.assign(meta, {
            profileImageShape: user?.profile_image_shape || null,
            blueVerified: user?.is_blue_verified === true,
            verified: user?.verification?.verified === true,
            verifiedType,
            identityVerified: user?.verification_info?.is_identity_verified === true,
            verifiedSinceMsec,
            protected: user?.privacy?.protected === true,
            createdCountryAccurate: profile?.created_country_accurate === true,
            learnMoreUrl: profile?.learn_more_url || null
        });
    }

    const result = { location, device, locationAccurate: profile?.location_accurate !== false, meta };
    if (!hasAccountData(result)) throw invalidResponse();
    return result;
}
