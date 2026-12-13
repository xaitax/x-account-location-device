/** Shared definitions and counting rules for the settings page and in-page editor. */
import { COUNTRY_LIST, REGION_LIST, LANGUAGE_LIST, ACCOUNT_LABELS } from '../shared/constants.js';
import { formatCountryName } from '../shared/utils.js';
import { FILTER_SOURCES } from '../shared/filter-registry.js';
import { ACCOUNT_COUNT_FILTERS, isAccountCountThreshold } from '../shared/account-counts.js';

export const SOURCES = [
    { key: 'countries', title: 'Countries', label: 'Country', icon: 'globe', hint: 'Countries reported by X.' },
    { key: 'regions', title: 'Regions', label: 'Region', icon: 'map', hint: 'X region labels and optional member countries.' },
    { key: 'accounts', title: 'Accounts', label: 'Account', icon: 'users', hint: 'New accounts, default pictures, activity or specific accounts.' },
    { key: 'tags', title: 'Display name', label: 'Display name', icon: 'tag', hint: 'Words or emoji in display names.' },
    { key: 'bioTags', title: 'Bio text', label: 'Bio text', icon: 'info', hint: 'Words or phrases in profile bios.' },
    { key: 'links', title: 'Domains & URLs', label: 'Link', icon: 'share', hint: 'Whole websites or exact URLs.' },
    { key: 'pcf', title: 'Account labels', label: 'Account label', icon: 'verified', hint: 'Parody, Commentary, Fan or grey checkmark.' },
    { key: 'affiliations', title: 'Organization affiliation', label: 'Organization', icon: 'affiliation', hint: 'Organization names or handles.' },
    { key: 'languages', title: 'Post languages', label: 'Post language', icon: 'languages', hint: 'The language X detects in a post.' },
    { key: 'allowedUsers', title: 'Always Show', label: 'Account', icon: 'atSign' }
].map(view => ({ ...FILTER_SOURCES.find(source => source.kind === view.key), ...view }));
// Presentation only: keep the source and setting keys stable for backups. Account rules
// are edited on the Accounts page, so this source only lists their saved rows.
export const COUNT_SOURCE = { key: 'accountCounts', title: 'Account rules', icon: 'users', group: 'accounts' };
export const FILTERS = SOURCES.filter(source => source.key !== 'allowedUsers')
    .flatMap(source => source.key === 'accounts' ? [COUNT_SOURCE, source] : [source]);
/** The filter types offered in Add filter and in the saved-filter source menu. */
export const CHOICES = FILTERS.filter(source => !source.group);
export const LOCATION_KINDS = new Set(['countries', 'regions']);
export const countFormat = new Intl.NumberFormat('en-US');
const days = value => value === 1 ? '1 day' : `${countFormat.format(value)} days`;
const amount = (value, one, many) => `${countFormat.format(value)} ${value === 1 ? one : many}`;
/** How each account rule reads, in the order the Accounts page lists them. */
export const ACCOUNT_RULES = {
    maxAccountAgeDays: {
        icon: 'calendar', hint: 'Accounts that joined X recently.',
        input: { before: 'Newer than', after: value => value === 1 ? 'day' : 'days' },
        summary: value => value === 1 ? 'Matches accounts that joined X in the last 24 hours.'
            : `Matches accounts that joined X in the last ${days(value)}.`,
        value: value => `Newer than ${days(value)}`,
        preset: days
    },
    defaultAvatar: {
        icon: 'userCircle', hint: 'Accounts that still use X’s default profile picture.',
        summary: () => 'Matches accounts that still use X’s default profile picture.',
        value: () => 'No picture of their own'
    },
    minHandleDigits: {
        icon: 'atSign', hint: 'Handles with many digits, like @name48213.',
        input: { before: 'At least', after: value => value === 1 ? 'digit' : 'digits' },
        summary: value => `Matches handles with ${amount(value, 'digit', 'digits')} or more anywhere in the @handle.`
    },
    minDisplayNameDigits: {
        icon: 'tag', hint: 'Display names with many digits. The @handle counts separately.',
        input: { before: 'At least', after: value => value === 1 ? 'digit' : 'digits' },
        summary: value => `Matches display names with ${amount(value, 'digit', 'digits')} or more.`
    },
    minFollowing: {
        icon: 'users', hint: 'Accounts that follow a very large number of others, not their followers.',
        input: { before: 'At least', after: value => value === 1 ? 'account followed' : 'accounts followed' },
        summary: value => `Matches accounts following ${amount(value, 'account', 'accounts')} or more.`
    },
    minPosts: {
        icon: 'chart', hint: 'Accounts with a very high total post count.',
        input: { before: 'At least', after: value => value === 1 ? 'post' : 'posts' },
        summary: value => `Matches accounts with ${amount(value, 'post', 'posts')} or more in total.`
    }
};
/** How a saved rule reads: "5,000 or more", or "Newer than 30 days". */
export const countValueText = (key, value) => ACCOUNT_RULES[key].value?.(value) ?? `${countFormat.format(value)} or more`;

/** A typed rule number: plain digits or groups like 5,000, within the rule's range. */
export function parseRuleNumber(raw, metric) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) return undefined;
    const value = Number(text.replaceAll(',', ''));
    return isAccountCountThreshold(value, metric.max) && value > 0 ? value : undefined;
}
export const CATALOGS = {
    countries: COUNTRY_LIST.map(value => ({ value, label: formatCountryName(value) })),
    regions: REGION_LIST.map(region => ({ value: region.key, label: region.name })),
    languages: LANGUAGE_LIST.map(language => ({ value: language.code, label: language.native && language.native !== language.name
        ? `${language.name} (${language.native})` : language.name })),
    pcf: ACCOUNT_LABELS.map(label => ({ value: label.value, label: label.name }))
};

const sourcesByKey = new Map(SOURCES.map(source => [source.key, source]));
const metricsByKey = new Map(ACCOUNT_COUNT_FILTERS.map(metric => [metric.key, metric]));
const labels = Object.fromEntries(Object.entries(CATALOGS).map(([kind, items]) =>
    [kind, new Map(items.map(({ value, label }) => [value, label]))]));

export const sourceFor = kind => sourcesByKey.get(kind);
export const metricFor = key => metricsByKey.get(key);

export function filterLabel(kind, value, settings) {
    if (kind === COUNT_SOURCE.key) return metricFor(value).label + ': ' + countValueText(value, settings[value]);
    if (kind === 'countries') return formatCountryName(value);
    if (kind === 'allowedUsers') return '@' + value;
    if (kind === 'accounts') return 'User ID ' + value;
    return labels[kind]?.get(value) || value;
}

function activeRules(settings) {
    return ACCOUNT_COUNT_FILTERS.filter(metric =>
        settings[metric.key] > 0 && isAccountCountThreshold(settings[metric.key], metric.max));
}

export function filterValues(source, sets, settings) {
    return source === COUNT_SOURCE ? activeRules(settings).map(metric => metric.key) : [...sets[source.key]];
}

// A count must not allocate a copy of every saved account or term on each keypress.
export function filterTotal(sets, settings, choice = null) {
    let count = 0;
    for (const source of FILTERS) {
        if (choice && source !== choice && source.group !== choice.key) continue;
        count += source === COUNT_SOURCE ? activeRules(settings).length : sets[source.key].size;
    }
    return count;
}
