/**
 * Setup guide: picker logic, saving through the real worker and profile client,
 * the captured sample account and the install flow. No network or browser.
 */
import assert from 'node:assert/strict';
import process from 'node:process';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { getRegionCountries } from '../src/shared/region-membership.js';
import { MESSAGE_TYPES, STORAGE_KEYS } from '../src/shared/constants.js';
import { createProfileClient } from '../src/shared/profile-client.js';
import * as pickerState from '../src/welcome/picker-state.js';
const { deriveSelection, tileState, chipState, tapCountry, tapRegion, regionCaption, searchLocations } = pickerState;

let groups = 0, failures = 0;
async function check(name, run) {
    try {
        await run();
        groups++;
        console.log(`PASS ${name}`);
    } catch (error) {
        failures++;
        console.log(`FAIL ${name}\n     ${String(error.message).split('\n')[0]}`);
    }
}

const snap = (countries = [], regions = [], selections = {}) =>
    ({ settings: { regionCountrySelections: selections }, filters: { blockedCountries: countries, blockedRegions: regions } });
const all = region => getRegionCountries(region);

await check('Empty filters block nothing', () => {
    const selection = deriveSelection(snap());
    assert.equal(selection.total, 0);
    assert.deepEqual(tileState('india', selection), { state: 'off', region: null });
    assert.equal(chipState('south asia', selection).state, 'off');
});

await check('A full region blocks its countries; their tiles name the region', () => {
    const selection = deriveSelection(snap([], ['south asia'], { 'south asia': all('south asia') }));
    assert.deepEqual(chipState('south asia', selection), { state: 'full', selected: 9, size: 9 });
    assert.deepEqual(tileState('pakistan', selection), { state: 'via', region: 'south asia' });
    assert.equal(selection.total, 9);
});

await check('Direct blocks win in tiles and every country counts once', () => {
    const selection = deriveSelection(snap(['india', 'nigeria'], ['south asia'], { 'south asia': all('south asia') }));
    assert.equal(tileState('india', selection).state, 'on');
    assert.equal(selection.total, 10);
});

await check('Label-only and subset regions are partial', () => {
    assert.deepEqual(chipState('south asia', deriveSelection(snap([], ['south asia']))), { state: 'partial', selected: 0, size: 9 });
    const selection = deriveSelection(snap([], ['south asia'], { 'south asia': ['india', 'iran', 'nepal'] }));
    assert.deepEqual(chipState('south asia', selection), { state: 'partial', selected: 3, size: 9 });
    assert.equal(tileState('pakistan', selection).state, 'off');
});

await check('Tapping a country toggles only its direct block', () => {
    const empty = deriveSelection(snap());
    assert.deepEqual(tapCountry('pakistan', empty), {
        messages: [{ type: MESSAGE_TYPES.SET_BLOCKED_COUNTRIES, payload: { action: 'add', country: 'pakistan' } }], hint: null
    });
    const on = deriveSelection(snap(['pakistan']));
    assert.equal(tapCountry('pakistan', on).messages[0].payload.action, 'remove');
    const via = deriveSelection(snap([], ['south asia'], { 'south asia': all('south asia') }));
    assert.deepEqual(tapCountry('pakistan', via), { messages: [], hint: 'Blocked through South Asia. Untick the region to unblock it.' });
});

await check('Countries blocked by a partly chosen region point to Settings, not to the chip', () => {
    const selection = deriveSelection(snap([], ['south asia'], { 'south asia': ['india', 'iran', 'pakistan'] }));
    assert.deepEqual(tapCountry('pakistan', selection),
        { messages: [], hint: 'Blocked through South Asia. Change that region in Settings → Blocking.' });
});

await check('Hints name every region that blocks a country', () => {
    const selection = deriveSelection(snap([], ['asia', 'south asia'], { asia: all('asia'), 'south asia': all('south asia') }));
    assert.equal(tileState('pakistan', selection).region, 'asia');
    assert.equal(tapCountry('pakistan', selection).hint, 'Blocked through Asia and South Asia. Untick those regions to unblock it.');
});

await check('Tapping a region blocks all of it; tapping a full region removes it', () => {
    assert.deepEqual(tapRegion('south asia', deriveSelection(snap([], ['south asia']))).messages, [{
        type: MESSAGE_TYPES.SET_SETTINGS,
        payload: { regionCountrySelection: { region: 'south asia', countries: all('south asia'), activate: true } }
    }]);
    assert.deepEqual(tapRegion('south asia', deriveSelection(snap([], ['south asia'], { 'south asia': all('south asia') }))).messages, [
        { type: MESSAGE_TYPES.SET_BLOCKED_REGIONS, payload: { action: 'remove', region: 'south asia' } },
        { type: MESSAGE_TYPES.SET_SETTINGS, payload: { regionCountrySelection: { region: 'south asia', countries: null } } }
    ]);
});

await check('Region captions name their main countries', () => {
    assert.equal(regionCaption('south asia'), 'India, Pakistan +7');
    assert.equal(regionCaption('africa'), 'Nigeria, Kenya +58');
    assert.equal(regionCaption('southeast asia'), 'Indonesia +10');
    assert.equal(regionCaption('west asia'), '18 countries');
});

await check('Search finds aliases, countries and regions', () => {
    assert.deepEqual(searchLocations('usa')[0], { kind: 'country', key: 'united states', label: 'United States' });
    const south = searchLocations('south');
    assert.ok(south.some(result => result.kind === 'region' && result.key === 'south asia'));
    assert.ok(south.some(result => result.kind === 'country' && result.key === 'south africa'));
    assert.deepEqual(searchLocations('   '), []);
});

await check('Rapid taps on one tile save once', async () => {
    const sent = [];
    let release;
    const queue = pickerState.createTapQueue(message => {
        sent.push(message);
        return new Promise(resolve => { release = () => resolve({ success: true }); });
    });
    const first = queue.run('country:india', [{ type: 'A' }]);
    assert.equal(queue.pending('country:india'), true);
    const second = await queue.run('country:india', [{ type: 'B' }]);
    assert.equal(second, false, 'a tap while the same save is pending is ignored');
    release();
    assert.equal(await first, true);
    assert.equal(queue.pending('country:india'), false);
    assert.deepEqual(sent, [{ type: 'A' }]);
});

await check('A failed save reports false and stops the sequence', async () => {
    const sent = [];
    const queue = pickerState.createTapQueue(async message => { sent.push(message.type); return { success: message.type !== 'A' }; });
    assert.equal(await queue.run('region:africa', [{ type: 'A' }, { type: 'B' }]), false);
    assert.deepEqual(sent, ['A']);
    assert.equal(await queue.run('region:africa', [{ type: 'B' }]), true);
});

await check('The guide opens on the profile of the X account it was opened from', async () => {
    const { guideUrl } = await import('../src/shared/guide-link.js');
    const { resolveProfileContext } = await import('../src/shared/profile-client.js');
    const api = { runtime: { getURL: path => `chrome-extension://id/${path}` },
        tabs: { query: async () => { throw new Error('URL context must win'); } } };
    const fromAccount = guideUrl(api, { accountId: '111', profileId: 'work' });
    assert.match(fromAccount, /^chrome-extension:\/\/id\/welcome\/welcome\.html\?/);
    assert.deepEqual(await resolveProfileContext(api, { href: fromAccount }), { accountId: '111' });
    const fromEditor = guideUrl(api, { accountId: null, profileId: 'work' });
    assert.deepEqual(await resolveProfileContext(api, { href: fromEditor }), { accountId: null, profileId: 'work' });
    assert.equal(guideUrl(api, {}), 'chrome-extension://id/welcome/welcome.html');
});

await check('With several profiles, the guide names the one it changes', () => {
    const profiles = [{ id: 'default', name: 'Default' }, { id: 'work', name: 'Work' }];
    assert.equal(pickerState.profileNote(profiles, 'work'), 'Changes save to your “Work” profile.');
    assert.equal(pickerState.profileNote([{ id: 'default', name: 'Default' }], 'default'), '');
    assert.equal(pickerState.profileNote(profiles, 'missing'), '');
});

// The real worker and profile client: the guide's writes equal what Settings writes.
const workerBundle = await rollup({ input: fileURLToPath(new URL('../src/background/service-worker.js', import.meta.url)) });
const { output } = await workerBundle.generate({ format: 'iife', name: 'WorkerUnderTest' });
await workerBundle.close();

function workerHarness(memory = {}, version = '5.1.0') {
    const broadcasts = [], created = [];
    const fromJSON = value => vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`, context);
    const event = { addListener() {} };
    const browser = {
        storage: { local: {
            async get(keys) {
                const wanted = keys === null || keys === undefined ? Object.keys(memory) : [].concat(keys);
                return fromJSON(Object.fromEntries(wanted.filter(key => Object.hasOwn(memory, key)).map(key => [key, memory[key]])));
            },
            async set(values) { Object.assign(memory, structuredClone(values)); },
            async remove(keys) { for (const key of [].concat(keys)) delete memory[key]; }
        }, onChanged: event },
        runtime: { onMessage: event, onInstalled: event, onStartup: event, onSuspend: event,
            getManifest: () => ({ version }), getURL: path => 'extension://id/' + path,
            async sendMessage(message) { broadcasts.push(JSON.parse(JSON.stringify(message))); } },
        tabs: { async query() { return []; }, async create(options) { created.push(options); }, async sendMessage() {} }
    };
    const context = vm.createContext({ browser, URL, URLSearchParams, TextEncoder, crypto: webcrypto, Response, Headers,
        AbortController, console: { log() {}, warn() {}, error() {}, debug() {} }, setInterval: () => 1, clearInterval() {},
        setTimeout, clearTimeout, fetch: async () => new Response('{}', { status: 404 }) });
    vm.runInContext(output[0].code.replaceAll('__BUILD_VERSION__', version), context);
    return { memory, broadcasts, created, worker: context.WorkerUnderTest,
        send: message => context.WorkerUnderTest.handleMessage(fromJSON(message)) };
}

async function guideClient(h, sent = []) {
    const client = createProfileClient({ transport: async message => {
        sent.push(message.type);
        return JSON.parse(JSON.stringify(await h.send(message)));
    } });
    await client.initialize({ accountId: null });
    return client;
}

async function apply(client, messages) {
    for (const message of messages) assert.equal((await client.send(message))?.success, true, `${message.type} saved`);
}

await check('Picker messages produce the filters Settings would write', async () => {
    const client = await guideClient(workerHarness());
    await apply(client, tapRegion('south asia', deriveSelection(client.state.snapshot)).messages);
    const snapshot = client.state.snapshot;
    assert.ok(snapshot.filters.blockedRegions.includes('south asia'));
    assert.equal(snapshot.settings.regionCountrySelections['south asia'].length, 9);
    assert.equal(chipState('south asia', deriveSelection(snapshot)).state, 'full');
    await apply(client, tapCountry('nigeria', deriveSelection(client.state.snapshot)).messages);
    assert.deepEqual([...client.state.snapshot.filters.blockedCountries], ['nigeria']);
    assert.equal(deriveSelection(client.state.snapshot).total, 10);
});

await check('Unticking a full region clears its label and countries', async () => {
    const client = await guideClient(workerHarness());
    await apply(client, tapRegion('south asia', deriveSelection(client.state.snapshot)).messages);
    await apply(client, tapRegion('south asia', deriveSelection(client.state.snapshot)).messages);
    const snapshot = client.state.snapshot;
    assert.equal(snapshot.filters.blockedRegions.includes('south asia'), false);
    assert.equal(Object.hasOwn(snapshot.settings.regionCountrySelections, 'south asia'), false);
    assert.equal(deriveSelection(snapshot).total, 0);
});

await check('Opening the guide writes nothing and keeps custom subsets', async () => {
    const h = workerHarness();
    const settings = await guideClient(h);
    await apply(settings, [{ type: MESSAGE_TYPES.SET_SETTINGS,
        payload: { regionCountrySelection: { region: 'south asia', countries: ['india', 'iran', 'nepal'], activate: true } } }]);
    const sent = [];
    const guide = await guideClient(h, sent);
    const selection = deriveSelection(guide.state.snapshot);
    assert.deepEqual(chipState('south asia', selection), { state: 'partial', selected: 3, size: 9 });
    assert.equal(tileState('iran', selection).state, 'via');
    assert.deepEqual(sent.filter(type => type.startsWith('SET_')), [], 'loading the guide sends no write');
});

await check('A second open page follows the picker\'s changes', async () => {
    const h = workerHarness();
    const guide = await guideClient(h);
    const settingsPage = await guideClient(h);
    h.broadcasts.length = 0;
    await apply(guide, tapCountry('nigeria', deriveSelection(guide.state.snapshot)).messages);
    await apply(guide, tapRegion('africa', deriveSelection(guide.state.snapshot)).messages);
    for (const message of h.broadcasts) settingsPage.accept(message);
    assert.deepEqual(deriveSelection(settingsPage.state.snapshot), deriveSelection(guide.state.snapshot));
    assert.equal(chipState('africa', deriveSelection(settingsPage.state.snapshot)).state, 'full');
});

await check('The sample generator keeps the capture date and the post text as X shows it', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xposed-sample-'));
    const out = path.join(dir, 'sample-account.mjs');
    fs.writeFileSync(path.join(dir, 'AboutAccountQuery.json'), JSON.stringify({ data: { user_result_by_screen_name: { result: {
        core: { screen_name: 'elonmusk', name: 'Elon Musk', created_at: '2009-06-02' }, rest_id: '44196397',
        about_profile: { account_based_in: 'United States', source: 'United States App Store', location_accurate: false }
    } } } }));
    fs.writeFileSync(path.join(dir, 'TweetDetail.json'), JSON.stringify({ data: { entry: { __typename: 'Tweet', rest_id: '1845452541024972992',
        legacy: { full_text: 'The tower has caught the rocket!! https://t.co/abcdefghij', display_text_range: [0, 33],
            created_at: 'Sun Oct 13 12:25:00 +0000 2024' } } } }));
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const run = args => execFileSync(process.execPath, ['scripts/make-sample-account.mjs', dir, ...args, '--out', out], { cwd, stdio: 'pipe' });
    assert.throws(() => run([]), 'an X capture needs its capture date');
    run(['2026-11-18']);
    const { SAMPLE_ACCOUNT } = await import(pathToFileURL(out).href);
    assert.equal(SAMPLE_ACCOUNT.capturedAt, '2026-11-18');
    assert.equal(SAMPLE_ACCOUNT.post.text, 'The tower has caught the rocket!!', 'no trailing t.co media link');
    assert.equal(SAMPLE_ACCOUNT.post.id, '1845452541024972992');
    fs.rmSync(dir, { recursive: true, force: true });
});

await check('A new install opens the guide', async () => {
    const h = workerHarness();
    await h.worker.handleInstalled({ reason: 'install' });
    assert.equal(h.created.length, 1);
    assert.ok(h.created[0].url.endsWith('welcome/welcome.html'), h.created[0].url);
});

await check('Updating from 5.0 opens the 5.1 notice once, without replaying setup', async () => {
    const h = workerHarness();
    await h.worker.handleInstalled({ reason: 'update', previousVersion: '5.0.0' });
    assert.deepEqual(h.created.map(tab => tab.url), ['extension://id/options/options.html?whats-new=true']);
    assert.equal(h.memory[STORAGE_KEYS.LAST_VERSION], '5.1.0');
    assert.equal(h.memory[STORAGE_KEYS.WHATS_NEW_SEEN], false);
});

await check('An opted-out update leaves the notice in Settings without opening a tab', async () => {
    const h = workerHarness({ [STORAGE_KEYS.SETTINGS]: { openChangelogOnUpdate: false } });
    await h.worker.handleInstalled({ reason: 'update', previousVersion: '5.0.0' });
    assert.deepEqual(h.created, []);
    assert.equal(h.memory[STORAGE_KEYS.WHATS_NEW_SEEN], false);
});

await check('Patch updates and reloads leave a dismissed notice closed', async () => {
    const h = workerHarness({ [STORAGE_KEYS.WHATS_NEW_SEEN]: true }, '5.1.1');
    for (const previousVersion of ['5.1.0', '5.1.1']) {
        await h.worker.handleInstalled({ reason: 'update', previousVersion });
    }
    assert.deepEqual(h.created, []);
    assert.equal(h.memory[STORAGE_KEYS.WHATS_NEW_SEEN], true);
});

await check('The sample account is a real, unedited capture', async () => {
    const { SAMPLE_ACCOUNT } = await import('../src/welcome/sample-account.js');
    const { profilePatchFromWire } = await import('../src/shared/profile-data.js');
    assert.equal(SAMPLE_ACCOUNT.screenName, 'elonmusk');
    assert.equal(SAMPLE_ACCOUNT.info.meta.restId, '44196397');
    assert.equal(typeof SAMPLE_ACCOUNT.info.locationAccurate, 'boolean');
    assert.ok(SAMPLE_ACCOUNT.info.location, 'X reported a location');
    assert.ok(profilePatchFromWire(SAMPLE_ACCOUNT.profile), 'profile is the extension\'s own projection');
    assert.match(SAMPLE_ACCOUNT.capturedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(SAMPLE_ACCOUNT.post.text.length > 0);
    assert.ok(Object.isFrozen(SAMPLE_ACCOUNT));
});

if (failures) {
    console.log(`\n${failures} setup-guide group(s) failed.`);
    process.exit(1);
}
console.log(`\n${groups} setup-guide groups passed. No network requests made.`);
