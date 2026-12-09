/**
 * Setup guide picker: what is blocked right now and what a tap sends.
 * Writes are the same messages Settings uses, so profiles, backups and every
 * open page stay in sync. Pure functions; no DOM, storage or network.
 */
import { COUNTRY_LIST, REGION_LIST, REGION_NAMES, MESSAGE_TYPES, canonicalCountry, isRegion } from '../shared/constants.js';
import { getRegionCountries } from '../shared/region-membership.js';
import { formatCountryName } from '../shared/utils.js';

export const POPULAR_COUNTRIES = Object.freeze(['india', 'nigeria', 'pakistan', 'bangladesh', 'russia', 'china', 'brazil', 'indonesia']);
export const FEATURED_REGIONS = Object.freeze(['south asia', 'africa', 'southeast asia']);
export const REGION_HIGHLIGHTS = Object.freeze({
    'south asia': Object.freeze(['india', 'pakistan']),
    africa: Object.freeze(['nigeria', 'kenya']),
    'southeast asia': Object.freeze(['indonesia'])
});

const REGION_KEYS = REGION_LIST.map(region => region.key);
const COUNTRIES = [...new Set(COUNTRY_LIST.filter(country => country && !isRegion(country)))].sort();

/** Summarize a profile snapshot into what each tile and chip should show. */
export function deriveSelection(snapshot) {
    const filters = snapshot?.filters || {};
    const selections = snapshot?.settings?.regionCountrySelections || {};
    const direct = new Set((filters.blockedCountries || []).map(canonicalCountry).filter(Boolean));
    const blocked = new Set((filters.blockedRegions || []).map(canonicalCountry));
    const regions = new Map();
    const via = new Map();
    const covered = new Set(direct);
    // REGION_LIST order decides which region a shared country is shown under.
    for (const region of REGION_KEYS) {
        if (!blocked.has(region)) continue;
        const members = new Set(getRegionCountries(region));
        const chosen = Array.isArray(selections[region]) ? selections[region] : [];
        const selected = new Set(chosen.map(canonicalCountry).filter(country => members.has(country)));
        const full = members.size > 0 && selected.size === members.size;
        regions.set(region, { state: full ? 'full' : 'partial', selected: selected.size, size: members.size });
        for (const country of selected) {
            covered.add(country);
            if (!direct.has(country)) via.set(country, [...(via.get(country) || []), region]);
        }
    }
    return { direct, regions, via, total: covered.size };
}

export function tileState(country, selection) {
    if (selection.direct.has(country)) return { state: 'on', region: null };
    const regions = selection.via.get(country);
    return regions ? { state: 'via', region: regions[0] } : { state: 'off', region: null };
}

const joinNames = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

export function chipState(region, selection) {
    return selection.regions.get(region) || { state: 'off', selected: 0, size: getRegionCountries(region).length };
}

/**
 * A tap changes only the direct block; a country blocked through regions explains itself.
 * A partly chosen region can't be narrowed here (its chip blocks it fully), so point to Settings.
 */
export function tapCountry(country, selection) {
    const tile = tileState(country, selection);
    if (tile.state === 'via') {
        const regions = selection.via.get(country);
        const names = joinNames(regions.map(region => REGION_NAMES[region]));
        const one = regions.length === 1;
        const hint = regions.some(region => chipState(region, selection).state === 'partial')
            ? `Blocked through ${names}. Change ${one ? 'that region' : 'those regions'} in Settings → Blocking.`
            : `Blocked through ${names}. Untick ${one ? 'the region' : 'those regions'} to unblock it.`;
        return { messages: [], hint };
    }
    const action = tile.state === 'on' ? 'remove' : 'add';
    return { messages: [{ type: MESSAGE_TYPES.SET_BLOCKED_COUNTRIES, payload: { action, country } }], hint: null };
}

/** Off or partial regions become fully blocked; a full region is removed with its countries. */
export function tapRegion(region, selection) {
    if (chipState(region, selection).state === 'full') {
        return { messages: [
            { type: MESSAGE_TYPES.SET_BLOCKED_REGIONS, payload: { action: 'remove', region } },
            { type: MESSAGE_TYPES.SET_SETTINGS, payload: { regionCountrySelection: { region, countries: null } } }
        ] };
    }
    return { messages: [{
        type: MESSAGE_TYPES.SET_SETTINGS,
        payload: { regionCountrySelection: { region, countries: [...getRegionCountries(region)], activate: true } }
    }] };
}

/**
 * One save at a time per tile or chip. A tap while its own save is still pending is
 * ignored, so double taps can't send overlapping or reordered writes.
 */
export function createTapQueue(send) {
    const active = new Set();
    return {
        pending: key => active.has(key),
        async run(key, messages) {
            if (active.has(key)) return false;
            active.add(key);
            try {
                for (const message of messages) {
                    const response = await send(message);
                    if (!response?.success) return false;
                }
                return true;
            } catch {
                return false;
            } finally {
                active.delete(key);
            }
        }
    };
}

/** With more than one filter profile, say which one the guide changes. */
export function profileNote(profiles, profileId) {
    if (!Array.isArray(profiles) || profiles.length < 2) return '';
    const profile = profiles.find(item => item.id === profileId);
    return profile ? `Changes save to your “${profile.name}” profile.` : '';
}

export function regionCaption(region) {
    const size = getRegionCountries(region).length;
    const highlights = REGION_HIGHLIGHTS[region];
    if (!highlights) return `${size} countries`;
    return `${highlights.map(formatCountryName).join(', ')} +${size - highlights.length}`;
}

/** Countries and regions for a search query: aliases first, then names that start with it, then the rest. */
export function searchLocations(query, limit = 8) {
    const text = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (!text) return [];
    const candidates = [
        ...REGION_KEYS.map(key => ({ kind: 'region', key, label: REGION_NAMES[key] })),
        ...COUNTRIES.map(key => ({ kind: 'country', key, label: formatCountryName(key) }))
    ];
    const alias = canonicalCountry(text);
    const rank = candidate => {
        if (candidate.key === alias && alias !== text) return 0;
        if (candidate.key.startsWith(text)) return 1;
        if (candidate.key.includes(text)) return 2;
        return candidate.key === alias ? 1 : 3;
    };
    return candidates
        .map(candidate => ({ candidate, score: rank(candidate) }))
        .filter(entry => entry.score < 3)
        .sort((left, right) => left.score - right.score ||
            (left.candidate.kind === right.candidate.kind ? 0 : left.candidate.kind === 'region' ? -1 : 1) ||
            left.candidate.label.localeCompare(right.candidate.label))
        .slice(0, limit)
        .map(entry => entry.candidate);
}
