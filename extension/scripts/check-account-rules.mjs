/**
 * Account rules under Blocking → Add filter → Accounts: following, posts, name digits,
 * account age (#90) and default picture (#56). Exercises the production observer verdict.
 * Run with `npm run check:account-rules`; no browser, network or dependencies.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseAst } from 'rollup/parseAst';
import { DEFAULT_SETTINGS } from '../src/shared/constants.js';
import {
    ACCOUNT_COUNT_FILTERS, isAccountCountThreshold, matchesAccountCount, measureAccountRule, accountAgeDays, isDefaultAvatarUrl
} from '../src/shared/account-counts.js';
import { projectProfileUser, profilePatchFromWire } from '../src/shared/profile-data.js';
import { setProfile, getProfile, clearProfiles } from '../src/content/profile-cache.js';
import { profileSettings } from '../src/shared/profiles.js';
import { prepareBackupImport } from '../src/shared/backup.js';

let checks = 0;
function check(name, action) {
    action();
    checks += 1;
    console.log(`✓ ${name}`);
}

function productionDeclarations(path, names) {
    const source = fs.readFileSync(new URL(path, import.meta.url), 'utf8');
    const declarations = parseAst(source).body.map(node => node.type === 'ExportNamedDeclaration' ? node.declaration : node);
    return names.map(name => {
        const declaration = declarations.find(node => node?.type === 'FunctionDeclaration' && node.id.name === name);
        assert.ok(declaration, `Exercise the actual production ${name} declaration`);
        return source.slice(declaration.start, declaration.end);
    }).join('\n');
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const ago = days => new Date(NOW - days * DAY).toISOString();
const ageRule = ACCOUNT_COUNT_FILTERS.find(rule => rule.key === 'maxAccountAgeDays');
const avatarRule = ACCOUNT_COUNT_FILTERS.find(rule => rule.key === 'defaultAvatar');
const DEFAULT_AVATAR = 'https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png';
const OWN_AVATAR = 'https://pbs.twimg.com/profile_images/1683325380441128960/yRsRRjGO_normal.jpg';

const verdicts = vm.createContext({ ACCOUNT_COUNT_FILTERS, isAccountCountThreshold, matchesAccountCount, measureAccountRule });
vm.runInContext(`${productionDeclarations('../src/content/observer.js', ['resolveAccountCountReasons'])}
globalThis.resolveAccountCountReasons = resolveAccountCountReasons;`, verdicts);
const reasons = (settings, { screenName = 'someone', profile = null, displayName = 'Someone', info = null } = {}) =>
    Array.from(verdicts.resolveAccountCountReasons(screenName, profile, { ...DEFAULT_SETTINGS, ...settings }, displayName, info));

check('Account age is a saved rule that starts off (#90)', () => {
    assert.ok(ageRule, 'The rule exists');
    assert.equal(DEFAULT_SETTINGS.maxAccountAgeDays, 0);
    assert.equal(ageRule.below, true, 'It matches accounts younger than the limit');
    assert.equal(ageRule.requiresProfile, false, 'Join dates come with the account data X-Posed already has');
    assert.equal(ageRule.max, 7300);
    assert.equal(profileSettings({ maxAccountAgeDays: 30 }, { partial: true }).maxAccountAgeDays, 30);
    assert.throws(() => profileSettings({ maxAccountAgeDays: 7301 }, { partial: true }));
    assert.throws(() => profileSettings({ maxAccountAgeDays: '30' }, { partial: true }));
    assert.equal(prepareBackupImport({ settings: { maxAccountAgeDays: 90 } }).settings.maxAccountAgeDays, 90);
    assert.throws(() => prepareBackupImport({ settings: { maxAccountAgeDays: -1 } }));
});

check('Account age counts whole days since X’s join date', () => {
    assert.equal(accountAgeDays(ago(10), NOW), 10);
    assert.equal(accountAgeDays(NOW - 10 * DAY + 1, NOW), 9, 'Milliseconds are accepted');
    assert.equal(accountAgeDays('Tue Jun 02 20:12:29 +0000 2009', Date.UTC(2009, 5, 12, 20, 12, 29)), 10, 'X’s own date format');
    assert.equal(accountAgeDays(NOW + 60 * 1000, NOW), 0, 'A clock a little ahead is still a new account');
    for (const unknown of [undefined, null, '', 'soon', NaN, NOW + 2 * DAY, Date.UTC(2005, 0, 1), {}]) {
        assert.equal(accountAgeDays(unknown, NOW), undefined, String(unknown));
    }
});

check('Newer than N days matches younger accounts only, and unknown never matches', () => {
    assert.equal(matchesAccountCount(9, 10, ageRule), true);
    assert.equal(matchesAccountCount(0, 10, ageRule), true);
    assert.equal(matchesAccountCount(10, 10, ageRule), false, 'Exactly N days old is not newer than N days');
    assert.equal(matchesAccountCount(undefined, 10, ageRule), false);
    assert.equal(matchesAccountCount(5, 0, ageRule), false, 'Zero keeps the rule off');
    assert.equal(matchesAccountCount(10, 10), true, 'Other rules stay inclusive minimums');
});

check('The observer reads the join date from account data or X’s own timeline data', () => {
    const settings = { maxAccountAgeDays: 30 };
    assert.deepEqual(reasons(settings, { info: { meta: { createdAt: ago(10) } } }), ['accountAge']);
    assert.deepEqual(reasons(settings, { info: { meta: { createdAt: ago(45) } } }), []);
    assert.deepEqual(reasons(settings, { info: { location: 'Belgium' } }), [], 'No known join date, no match');
    assert.deepEqual(reasons(settings, { profile: { createdAt: NOW - 3 * DAY } }), ['accountAge'],
        'Works before any lookup, from the profile X sent with the timeline');
    assert.deepEqual(reasons({}, { info: { meta: { createdAt: ago(1) } } }), [], 'Off by default');
    assert.deepEqual(reasons({ minHandleDigits: 3, maxAccountAgeDays: 30 }, { screenName: 'abc1234', info: { meta: { createdAt: ago(2) } } }),
        ['handleDigits', 'accountAge'], 'Rules still work side by side');
    assert.equal(measureAccountRule(ageRule, { profile: { createdAt: NOW - 3 * DAY }, info: { meta: { createdAt: ago(400) } } }), 3,
        'Fresh timeline data comes first');
});

check('X’s timeline data carries the join date, validated before it is kept', () => {
    const created = 'Tue Jun 02 20:12:29 +0000 2009';
    const projected = projectProfileUser({ core: { screen_name: 'Alice', created_at: created } });
    assert.equal(projected.c, Date.parse(created));
    assert.deepEqual(profilePatchFromWire(projected), { createdAt: Date.parse(created) });
    assert.equal(projectProfileUser({ core: { screen_name: 'alice' }, legacy: { created_at: created } }).c, Date.parse(created),
        'The older legacy shape too');
    assert.equal(projectProfileUser({ core: { screen_name: 'alice', created_at: 'not a date' } }), null, 'Nothing else known, nothing to relay');
    clearProfiles();
    setProfile('alice', { createdAt: Date.parse(created) });
    assert.equal(getProfile('alice').createdAt, Date.parse(created));
    for (const invalid of ['2009', -1, NaN, 1.5, Date.UTC(2005, 0, 1), NOW + 2 * DAY, Number.MAX_SAFE_INTEGER + 2]) {
        setProfile('bob', { createdAt: invalid });
        assert.equal(getProfile('bob')?.createdAt, undefined, String(invalid));
    }
    clearProfiles();
});

check('Default profile picture is an on/off rule that starts off (#56)', () => {
    assert.ok(avatarRule, 'The rule exists');
    assert.equal(DEFAULT_SETTINGS.defaultAvatar, 0);
    assert.equal(avatarRule.flag, true);
    assert.equal(avatarRule.max, 1, 'Saved as 0 (off) or 1 (on)');
    assert.equal(avatarRule.requiresProfile, false, 'The account data behind each badge has the picture too');
    assert.equal(profileSettings({ defaultAvatar: 1 }, { partial: true }).defaultAvatar, 1);
    assert.throws(() => profileSettings({ defaultAvatar: 2 }, { partial: true }));
    assert.throws(() => profileSettings({ defaultAvatar: true }, { partial: true }));
    assert.equal(prepareBackupImport({ settings: { defaultAvatar: 1 } }).settings.defaultAvatar, 1);
});

check('Only X’s own default picture counts as a default picture', () => {
    for (const url of [DEFAULT_AVATAR, 'https://abs.twimg.com/sticky/default_profile_images/default_profile_400x400.png',
        'https://abs.twimg.com/sticky/default_profile_images/default_profile.png']) assert.equal(isDefaultAvatarUrl(url), true, url);
    for (const url of [OWN_AVATAR, 'https://example.com/sticky/default_profile_images/default_profile.png',
        'https://abs.twimg.com/profile_images/default_profile.png', 'default_profile_images', '', null, undefined, 42]) {
        assert.equal(isDefaultAvatarUrl(url), false, String(url));
    }
});

check('The observer reads the picture from X’s timeline data or account data', () => {
    const settings = { defaultAvatar: 1 };
    assert.deepEqual(reasons(settings, { profile: { defaultAvatar: true } }), ['defaultAvatar']);
    assert.deepEqual(reasons(settings, { profile: { defaultAvatar: false } }), []);
    assert.deepEqual(reasons(settings, { info: { meta: { avatarUrl: DEFAULT_AVATAR } } }), ['defaultAvatar']);
    assert.deepEqual(reasons(settings, { info: { meta: { avatarUrl: OWN_AVATAR } } }), []);
    assert.deepEqual(reasons(settings, { info: { location: 'Belgium', meta: { avatarUrl: null } } }), [], 'An unknown picture never matches');
    assert.deepEqual(reasons({}, { profile: { defaultAvatar: true } }), [], 'Off by default');
    assert.equal(measureAccountRule(avatarRule, { profile: { defaultAvatar: false }, info: { meta: { avatarUrl: DEFAULT_AVATAR } } }), 0,
        'Fresh timeline data comes first');
});

check('X’s timeline data says whether the picture is the default, without keeping its address', () => {
    const user = extra => projectProfileUser({ core: { screen_name: 'Alice' }, ...extra });
    assert.equal(user({ avatar: { image_url: DEFAULT_AVATAR } }).a, true);
    assert.equal(user({ avatar: { image_url: OWN_AVATAR } }).a, false);
    assert.equal(user({ legacy: { default_profile_image: true } }).a, true, 'The classic flag');
    assert.equal(user({ avatar: { image_url: OWN_AVATAR }, legacy: { default_profile_image: true } }).a, false, 'The current picture wins');
    assert.equal(user({}), null, 'Unknown stays unknown');
    assert.deepEqual(profilePatchFromWire(user({ avatar: { image_url: DEFAULT_AVATAR } })), { defaultAvatar: true });
    assert.ok(!JSON.stringify(user({ avatar: { image_url: OWN_AVATAR } })).includes('pbs.twimg.com'), 'No picture address is relayed');
    clearProfiles();
    setProfile('alice', { defaultAvatar: true });
    assert.equal(getProfile('alice').defaultAvatar, true);
    setProfile('alice', { defaultAvatar: false });
    assert.equal(getProfile('alice').defaultAvatar, false, 'A new picture replaces the old answer');
    for (const invalid of [1, 'true', null, {}]) {
        setProfile('bob', { defaultAvatar: invalid });
        assert.equal(getProfile('bob')?.defaultAvatar, undefined, String(invalid));
    }
    clearProfiles();
});

console.log(`\n${checks} account-rule checks passed.`);
