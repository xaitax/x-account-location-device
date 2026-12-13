/** What can a card show now, and when do its details need a refresh? */
import { CACHE_CONFIG } from '../shared/constants.js';
import {
    hasNewerObservation, hasRichMetadata, metadataObservedAt, sameAccountSignals, hasConflictingSharedMetadata
} from '../shared/account-metadata.js';

export function hasUsableMetadata(info, now = Date.now()) {
    if (!hasRichMetadata(info)) return false;
    const observedAt = metadataObservedAt(info, now);
    const deadline = Object.hasOwn(info, 'metaExpiresAt') ? info.metaExpiresAt : info.expiresAt;
    if (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= now)) return false;
    // Unknown age may be displayed, but can never suppress revalidation.
    return observedAt === null || observedAt + CACHE_CONFIG.EXPIRY_MS > now;
}

export function mergeHovercardInfo(candidate, current) {
    if (!candidate) return current || {};
    if (!current) return candidate;
    const candidateWins = !hasNewerObservation(current, candidate) &&
        (hasNewerObservation(candidate, current) || hasRichMetadata(candidate) || !hasRichMetadata(current));
    const newest = candidateWins ? candidate : current;
    const older = candidateWins ? current : candidate;
    if (hasUsableMetadata(newest) || !hasUsableMetadata(older)) return newest;
    // A later signal-only observation must not discard known details, nor may
    // an old handle snapshot donate another account's identity or warning.
    const sameAccount = /^\d+$/.test(String(newest.meta?.restId || '')) &&
        String(newest.meta.restId) === String(older.meta?.restId);
    const createdAt = typeof newest.meta?.createdAt === 'string' ? Date.parse(newest.meta.createdAt) : NaN;
    if (!sameAccount || !sameAccountSignals(newest, older) ||
        hasConflictingSharedMetadata(older.meta, newest.meta, createdAt)) return newest;
    const merged = { ...newest, meta: older.meta, metaTimestamp: metadataObservedAt(older) };
    const deadline = Object.hasOwn(older, 'metaExpiresAt') ? older.metaExpiresAt : older.expiresAt;
    if (deadline !== undefined) merged.metaExpiresAt = deadline;
    else delete merged.metaExpiresAt;
    return merged;
}

export function selectKnownHovercardInfo(initialInfo, cached, now = Date.now()) {
    const initialId = initialInfo?.meta?.restId;
    const cachedId = cached?.data?.meta?.restId;
    if (initialId && cachedId && String(initialId) !== String(cachedId)) cached = null;
    let info = mergeHovercardInfo(cached?.data, initialInfo);
    const complete = hasUsableMetadata(info, now);
    if (hasRichMetadata(info) && !complete) {
        // Do not resurrect metadata past its original hard expiry.
        info = { ...info, meta: { partial: true, name: info.meta.name, restId: info.meta.restId } };
    }
    return { info, complete, observedAt: complete ? metadataObservedAt(info, now) : null };
}

export function sameMetadataSnapshot(left, right) {
    const observedAt = metadataObservedAt(left);
    const deadline = info => info?.metaExpiresAt ?? info?.expiresAt ??
        (metadataObservedAt(info) === null ? null : metadataObservedAt(info) + CACHE_CONFIG.EXPIRY_MS);
    return observedAt !== null && observedAt === metadataObservedAt(right) && deadline(left) === deadline(right) &&
        sameAccountSignals(left, right) &&
        JSON.stringify(left?.meta) === JSON.stringify(right?.meta);
}
