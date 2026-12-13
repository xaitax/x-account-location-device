/** Exercise the same pure logic used for DOM authors and stored parent records. */
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, GOVERNMENT_LABEL } from '../src/shared/constants.js';
import { resolveAuthorReasons, appendPostReasons, blocksLanguage } from '../src/content/filter-engine.js';

const settings = {
    ...DEFAULT_SETTINGS, minPosts: 50, minDisplayNameDigits: 2, showVpnUsers: false,
    profileEnrichment: true, locationFiltersVerifiedOnly: true, regionCountrySelections: { europe: ['belgium'] }
};
const filters = {
    settings, blockedAccounts: new Set(['31']), blockedCountries: new Set(['belgium']),
    blockedRegions: new Set(['europe']), blockedTags: new Set(['foo']), blockedBioTags: new Set(['art']),
    blockedLinks: new Set(['example.com']), blockedPcf: new Set([GOVERNMENT_LABEL, 'fan']),
    blockedAffiliations: new Set(['club']), blockedLanguages: new Set(['fr', 'und'])
};
const unexpected = () => assert.fail('An inactive rule or structured label should skip this DOM read');
const facts = {
    screenName: 'sample', accountId: '31', displayName: 'Foo 12', location: 'Belgium',
    profile: { pcf: 'fan', websiteHosts: ['example.com'], bio: 'Artist', tweets: 50 },
    info: { locationAccurate: false, meta: { affiliate: { name: 'My Club' } } },
    isVerified: () => true, isGovernment: () => false, labelTokens: unexpected
};
const reasons = resolveAuthorReasons(facts, filters);
appendPostReasons(reasons, facts.info, 'fr-CA', filters);
assert.deepEqual(reasons, ['account', 'country', 'region', 'tag', 'bio', 'link', 'label',
    'affiliation', 'posts', 'displayNameDigits', 'vpn', 'language']);
assert.deepEqual(resolveAuthorReasons({ ...facts, location: 'Canada', isVerified: unexpected },
    { settings, blockedCountries: filters.blockedCountries }), ['posts', 'displayNameDigits']);
assert.deepEqual(resolveAuthorReasons({ ...facts, isVerified: () => false, labelTokens: () => ['fan account'] },
    { ...filters, settings: { ...settings, profileEnrichment: false } }),
['account', 'tag', 'label', 'affiliation', 'displayNameDigits']);
assert.deepEqual(resolveAuthorReasons({ ...facts, profile: { pcf: GOVERNMENT_LABEL } },
    { settings: {}, blockedPcf: filters.blockedPcf }), []);
assert.deepEqual(resolveAuthorReasons({ ...facts, isGovernment: () => true, profile: { pcf: 'other' } },
    { settings: {}, blockedPcf: filters.blockedPcf }), ['label']);
assert.deepEqual(resolveAuthorReasons({ isVerified: unexpected, labelTokens: unexpected,
    isGovernment: () => false }, { settings, blockedPcf: new Set([GOVERNMENT_LABEL]) }), []);
assert.equal(blocksLanguage('und', filters.blockedLanguages), false);
assert.equal(blocksLanguage('fr-FR', filters.blockedLanguages), true);
assert.equal(blocksLanguage(undefined, filters.blockedLanguages), false);
console.log('PASS ordered filters, profile opt-out, lazy checks, label provenance and language rules');
