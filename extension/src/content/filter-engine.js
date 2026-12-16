/** One ordered verdict for visible authors and previously observed posts. */
import { canonicalCountry, GOVERNMENT_LABEL } from '../shared/constants.js';
import { matchingBlockedRegions } from '../shared/region-membership.js';
import { extractTagsFromText } from '../shared/utils.js';
import { findBlockedDomain, findBlockedExactUrl } from '../shared/domain-utils.js';
import { BLOCKING_MODES, defaultBlockingMode, strongerBlockingMode } from '../shared/blocking-modes.js';
import {
    ACCOUNT_COUNT_FILTERS, isAccountCountThreshold, matchesAccountCount, measureAccountRule
} from '../shared/account-counts.js';

// The caller supplies the identity observed on this post. Never infer a past author's
// ID from today's handle. Expensive badge and label reads are lazy on both surfaces.
export function resolveAuthorReasons(facts, filters) {
    const { screenName, accountId, info, displayName, location } = facts;
    const { settings, blockedAccounts, blockedCountries, blockedRegions, blockedTags,
        blockedPcf, blockedBioTags, blockedLinks, blockedAffiliations } = filters;
    const profile = settings.profileEnrichment === false ? null : facts.profile;
    const reasons = [];
    if (accountId && blockedAccounts?.has(accountId)) reasons.push('account');
    if (location && (blockedCountries?.size || blockedRegions?.size)) {
        const country = canonicalCountry(location);
        const byCountry = country && blockedCountries?.has(country);
        const byRegion = blockedRegions?.size &&
            matchingBlockedRegions(country, blockedRegions, settings.regionCountrySelections).length > 0;
        if ((byCountry || byRegion) && (settings.locationFiltersVerifiedOnly !== true || facts.isVerified())) {
            if (byCountry) reasons.push('country');
            if (byRegion) reasons.push('region');
        }
    }
    if (hasBlockedTag(displayName, blockedTags)) reasons.push('tag');
    if (hasBlockedBio(profile, blockedBioTags, settings)) reasons.push('bio');
    if (hasBlockedLink(profile, blockedLinks, settings)) reasons.push('link');
    if (blockedPcf?.size && hasBlockedLabel(facts, blockedPcf, profile?.pcf)) reasons.push('label');
    if (hasBlockedAffiliation(info?.meta, blockedAffiliations)) reasons.push('affiliation');
    if (screenName) {
        appendAccountRules(reasons, settings, { screenName, profile, displayName, info });
    }
    return reasons;
}

/** A direct country beats overlapping regional coverage. Other hide reasons still win. */
export function matchedCountryAction(settings, reasons, location, warning) {
    if (!reasons.includes('country')) return null;
    const mode = settings.countryActions?.[canonicalCountry(location)];
    if (!Object.hasOwn(BLOCKING_MODES, mode)) return null;
    if (warning || reasons.some(reason => reason !== 'country' && reason !== 'region')) {
        return strongerBlockingMode(mode, defaultBlockingMode(settings)) === mode ? mode : null;
    }
    return mode;
}

function appendAccountRules(reasons, settings, account) {
    for (const rule of ACCOUNT_COUNT_FILTERS) {
        const threshold = settings[rule.key];
        if (!threshold || !isAccountCountThreshold(threshold, rule.max)) continue;
        if (matchesAccountCount(measureAccountRule(rule, account), threshold, rule)) reasons.push(rule.reason);
    }
}

// Only a grey badge proves government status. A structured PCF label wins over
// translated text for every other label, even if neither matches the filters.
function hasBlockedLabel(facts, blocked, structured) {
    if (blocked.has(GOVERNMENT_LABEL)) {
        if (facts.isGovernment()) return true;
        if (blocked.size === 1) return false;
    }
    if (structured) return structured !== GOVERNMENT_LABEL && blocked.has(structured);
    const tokens = facts.labelTokens();
    if (!tokens) return false;
    for (const value of blocked) {
        if (value === GOVERNMENT_LABEL) continue;
        for (const token of tokens) {
            if (token.includes(value)) return true;
        }
    }
    return false;
}

export function hidesLocationWarning(info, settings) {
    return info?.locationAccurate === false && settings.showVpnUsers === false;
}

export function blocksLanguage(language, blockedLanguages) {
    if (!language || !blockedLanguages?.size) return false;
    const primary = language.split('-', 1)[0];
    return !!primary && primary !== 'und' && blockedLanguages.has(primary);
}

// Related posts combine these reasons. Main posts keep independent presentation
// markers so revealing a quote cannot hide its parent or change the focal post.
export function appendPostReasons(reasons, info, language, filters) {
    if (hidesLocationWarning(info, filters.settings)) reasons.push('vpn');
    if (blocksLanguage(language, filters.blockedLanguages)) reasons.push('language');
}

function hasBlockedTag(displayName, blockedTags) {
    if (!displayName || !blockedTags?.size) return false;
    for (const tag of extractTagsFromText(displayName)) {
        if (blockedTags.has(tag)) return true;
    }
    const lower = displayName.toLowerCase();
    for (const tag of blockedTags) {
        if (lower.includes(tag.toLowerCase())) return true;
    }
    return false;
}

function hasBlockedBio(profile, blockedBioTags, settings) {
    if (!profile || !blockedBioTags?.size) return false;
    const bio = profile.bio?.toLowerCase() || '';
    const location = settings.bioTagsMatchLocation === true ? profile.location?.toLowerCase() || '' : '';
    for (const term of blockedBioTags) {
        const needle = term.trim().toLowerCase();
        if (needle && (bio.includes(needle) || location.includes(needle))) return true;
    }
    return false;
}

function hasBlockedLink(profile, blockedLinks, settings) {
    if (!profile || !blockedLinks?.size) return false;
    return findBlockedDomain(profile.websiteHosts, blockedLinks) !== null ||
        findBlockedDomain(profile.bioHosts, blockedLinks) !== null ||
        findBlockedExactUrl(profile.websiteUrls, blockedLinks) !== null ||
        findBlockedExactUrl(profile.bioUrls, blockedLinks) !== null ||
        (settings.linksMatchLocation === true && (
            findBlockedDomain(profile.locationHosts, blockedLinks) !== null ||
            findBlockedExactUrl(profile.locationUrls, blockedLinks) !== null
        ));
}

function hasBlockedAffiliation(meta, blockedAffiliations) {
    if (!meta || !blockedAffiliations || blockedAffiliations.size === 0) return false;

    const candidates = [];
    if (meta.affiliate && meta.affiliate.name) candidates.push(String(meta.affiliate.name).toLowerCase());
    if (meta.affiliateUsername) candidates.push(String(meta.affiliateUsername).toLowerCase());
    if (candidates.length === 0) return false;

    for (const blocked of blockedAffiliations) {
        const needle = blocked.toLowerCase().trim();
        if (!needle) continue;
        for (const candidate of candidates) {
            if (candidate.includes(needle) || needle.includes(candidate)) return true;
        }
    }
    return false;
}
