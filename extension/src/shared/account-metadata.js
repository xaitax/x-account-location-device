/** Source timestamps order observations; the time a hover cache was filled does not. */
export function hasNewerObservation(current, candidate) {
    const now = Date.now();
    const observedAt = info => Number.isFinite(info?.timestamp) && info.timestamp > 0 && info.timestamp <= now
        ? info.timestamp : null;
    const currentTime = observedAt(current);
    const candidateTime = observedAt(candidate);
    return currentTime !== null && (candidateTime === null || currentTime > candidateTime);
}

// A lean page/cloud response can have `meta` without being a complete About
// response. Explicit null/false values are known answers, not missing data.
export function hasRichMetadata(info) {
    const meta = info?.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.partial) return false;
    const fields = ['name', 'avatarUrl', 'createdAt', 'restId', 'affiliateUsername', 'affiliate',
        'usernameChanges', 'profileImageShape', 'blueVerified', 'verified', 'verifiedType',
        'identityVerified', 'verifiedSinceMsec', 'protected', 'createdCountryAccurate', 'learnMoreUrl'];
    return fields.every(field => Object.hasOwn(meta, field) && meta[field] !== undefined) &&
        ['blueVerified', 'verified', 'identityVerified', 'protected', 'createdCountryAccurate']
            .every(field => typeof meta[field] === 'boolean');
}

export function metadataObservedAt(info, now = Date.now()) {
    const time = Object.hasOwn(info || {}, 'metaTimestamp') ? info.metaTimestamp : info?.timestamp;
    return Number.isFinite(time) && time > 0 && time <= now ? time : null;
}

export function hasConflictingSharedMetadata(complete, partial, createdAt = Date.parse(partial?.createdAt)) {
    if (Number.isFinite(createdAt) && createdAt !== Date.parse(complete?.createdAt)) return true;
    if (typeof partial?.usernameChanges === 'number' && partial.usernameChanges !== complete?.usernameChanges) return true;
    const label = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
    const previousLabels = [label(complete?.affiliate?.name), label(complete?.affiliateUsername)];
    return [label(partial?.affiliate?.name), label(partial?.affiliateUsername)]
        .some(value => value && !previousLabels.includes(value));
}

export function sameAccountSignals(a, b) {
    return a?.location === b?.location && a?.device === b?.device &&
        (a?.locationAccurate === false) === (b?.locationAccurate === false);
}
