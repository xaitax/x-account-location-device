/** What the popup says about the selected profile's filters and what they have caught. No DOM. */
import { FILTER_SOURCES } from './filter-registry.js';
import { ACCOUNT_COUNT_FILTERS, isAccountCountThreshold } from './account-counts.js';
import { REGION_NAMES, canonicalCountry } from './constants.js';
import { formatCountryName } from './utils.js';

const UNKNOWN_PLACES = new Set(['', 'unknown', 'unknown location']);

/**
 * The number Blocking → Saved filters shows: every saved rule except Always Show,
 * plus each account rule that is on.
 */
export function savedFilterCount({ filters = {}, settings = {} } = {}) {
    let total = 0;
    for (const source of FILTER_SOURCES) {
        if (source.kind === 'allowedUsers' || !Array.isArray(filters?.[source.field])) continue;
        total += new Set(filters[source.field]).size;
    }
    for (const rule of ACCOUNT_COUNT_FILTERS) {
        const value = settings?.[rule.key];
        if (isAccountCountThreshold(value, rule.max) && value > 0) total++;
    }
    return total;
}

/**
 * The places filter statistics caught most often, largest first. Spellings of one
 * place are merged, unknown locations are left out, and `more` counts the rest.
 */
export function rankedPlaces(counts, limit = 4) {
    const merged = new Map();
    for (const [name, count] of Object.entries(counts || {})) {
        if (!Number.isSafeInteger(count) || count <= 0) continue;
        const key = canonicalCountry(name);
        if (UNKNOWN_PLACES.has(key)) continue;
        merged.set(key, (merged.get(key) || 0) + count);
    }
    const places = [...merged].map(([key, count]) => ({ key, label: REGION_NAMES[key] || formatCountryName(key), count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return { top: places.slice(0, limit), more: Math.max(0, places.length - limit) };
}

/** "since Dec 8", naming the year only when it isn't the current one. Empty when unknown. */
export function sinceLabel(since, now = Date.now(), locale = undefined, format = date => `since ${date}`) {
    if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0 || since > now) return '';
    const date = new Date(since);
    const options = { month: 'short', day: 'numeric' };
    if (date.getFullYear() !== new Date(now).getFullYear()) options.year = 'numeric';
    return format(date.toLocaleDateString(locale, options));
}
