/** Popup Hide/Highlight switch: wiring of the shared control. No browser or network. */
import { message } from './locale-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import process from 'node:process';
import vm from 'node:vm';
import { parseAst } from 'rollup/parseAst';
import { MESSAGE_TYPES } from '../src/shared/constants.js';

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

function productionFunctions(path, names) {
    const source = fs.readFileSync(new URL(path, import.meta.url), 'utf8');
    const declarations = parseAst(source).body
        .map(node => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
        .filter(node => node?.type === 'FunctionDeclaration' && names.includes(node.id.name));
    assert.equal(declarations.length, names.length, `${path}: exercise every requested production function`);
    return declarations.map(node => source.slice(node.start, node.end)).join('\n');
}

const source = productionFunctions('../src/popup/popup.js', ['syncBlockingMode', 'renderBlockingMode']);

function popup({ settings = { enabled: true, highlightBlockedTweets: false }, settingsLoaded = true } = {}) {
    const created = [], calls = [], sent = [], appended = [];
    const sandbox = {
        MESSAGE_TYPES, settings, settingsLoaded,
        profileClient: { state: { accountId: null, profileId: 'default' },
            send: async message => { sent.push(JSON.parse(JSON.stringify(message))); return { success: true }; } },
        byId: id => (id === 'blocking-mode-host' ? { append: element => appended.push(element) } : null),
        createBlockingModeControl: options => {
            created.push(options);
            return { element: { disabled: false },
                update: (next, revision) => calls.push(['update', revision]),
                reset: (next, revision) => calls.push(['reset', revision]) };
        }
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(`let blockingMode = null, blockingModeContext = '';\n${source}`, context);
    const set = (name, value) => vm.runInContext(`${name} = ${JSON.stringify(value)}`, context);
    return { sandbox, context, created, calls, sent, appended, set,
        element: () => vm.runInContext('blockingMode?.element', context) };
}

await check('The first loaded settings create the switch once', () => {
    const p = popup();
    p.sandbox.syncBlockingMode(3);
    p.sandbox.syncBlockingMode(3);
    assert.equal(p.created.length, 1);
    assert.equal(p.created[0].id, 'popup-blocking-mode');
    assert.equal(p.created[0].revision, 3);
    assert.equal(p.appended.length, 1);
});

await check('Later snapshots update it and a new profile resets it', () => {
    const p = popup();
    p.sandbox.syncBlockingMode(3);
    p.sandbox.syncBlockingMode(7);
    p.sandbox.profileClient.state.profileId = 'work';
    p.sandbox.syncBlockingMode(2);
    assert.deepEqual(p.calls, [['update', 7], ['reset', 2]]);
});

await check('Choosing Highlight saves through the profile client', async () => {
    const p = popup();
    p.sandbox.syncBlockingMode(1);
    await p.created[0].onChange({ highlightBlockedTweets: true });
    assert.deepEqual(p.sent, [{ type: MESSAGE_TYPES.SET_SETTINGS, payload: { highlightBlockedTweets: true } }]);
});

await check('The switch is disabled while X-Posed is paused or loading', () => {
    const p = popup();
    p.sandbox.syncBlockingMode(1);
    p.sandbox.renderBlockingMode();
    assert.equal(p.element().disabled, false);
    p.set('settings', { enabled: false });
    p.sandbox.renderBlockingMode();
    assert.equal(p.element().disabled, true);
    p.set('settings', { enabled: true });
    p.set('settingsLoaded', false);
    p.sandbox.renderBlockingMode();
    assert.equal(p.element().disabled, true);
});

await check('The popup opens the setup guide on its X account’s profile', async () => {
    const created = [];
    let closed = 0;
    const sandbox = {
        profileClient: { state: { accountId: '111', profileId: 'work' } },
        browserAPI: { runtime: { getURL: path => `chrome-extension://id/${path}` }, tabs: { create: async options => { created.push(options); } } },
        guideUrl: (api, context) => `${api.runtime.getURL('welcome/welcome.html')}?accountId=${context.accountId}`,
        window: { close: () => { closed++; } }, setStatus() {}
    };
    vm.runInContext(productionFunctions('../src/popup/popup.js', ['openGuide']), vm.createContext(sandbox));
    let prevented = false;
    await sandbox.openGuide({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(JSON.parse(JSON.stringify(created)), [{ url: 'chrome-extension://id/welcome/welcome.html?accountId=111' }]);
    assert.equal(closed, 1);
});

await check('Saved filters are counted like Blocking → Saved filters: Always Show is left out, rules that are on count once each', async () => {
    const { savedFilterCount } = await import('../src/shared/filter-summary.js');
    assert.equal(savedFilterCount(), 0);
    assert.equal(savedFilterCount({ filters: { blockedCountries: ['india', 'india', 'japan'], blockedRegions: ['south asia'],
        blockedAccounts: ['123'], allowedUsers: ['reader', 'friend'], blockedTags: 'not a list' },
    settings: { maxAccountAgeDays: 30, defaultAvatar: 1, minFollowing: 0, minPosts: -4, minHandleDigits: 99 } }), 6);
});

await check('The most-caught places merge spellings, skip unknown locations and say how many more there are', async () => {
    const { rankedPlaces } = await import('../src/shared/filter-summary.js');
    const result = rankedPlaces({ India: 30, india: 20, 'United States': 29, Unknown: 90, 'South Asia': 24,
        Japan: 5, Vietnam: 8, Thailand: 7, Chile: -1, Peru: 1.5 }, 4);
    assert.deepEqual(result.top.map(place => [place.key, place.label, place.count]),
        [['india', 'India', 50], ['united states', 'United States', 29], ['south asia', 'South Asia', 24], ['vietnam', 'Vietnam', 8]]);
    assert.equal(result.more, 2, 'Thailand and Japan; invalid counts are not places');
    assert.deepEqual(rankedPlaces(null), { top: [], more: 0 });
    assert.deepEqual(rankedPlaces({ Brazil: 3, Austria: 3 }).top.map(place => place.label), ['Austria', 'Brazil'], 'Ties read alphabetically');
});

await check('The since date names the year only when it isn’t the current one', async () => {
    const { sinceLabel } = await import('../src/shared/filter-summary.js');
    const now = Date.UTC(2026, 11, 9, 12);
    assert.equal(sinceLabel(Date.UTC(2026, 11, 8, 12), now, 'en-US'), 'since Dec 8');
    assert.equal(sinceLabel(Date.UTC(2025, 10, 30, 12), now, 'en-US'), 'since Nov 30, 2025');
    for (const invalid of [undefined, null, 0, -1, NaN, now + 86400000, 'Dec 8']) assert.equal(sinceLabel(invalid, now, 'en-US'), '', String(invalid));
});

function popupElements() {
    const elements = {};
    const make = tag => ({ tag, children: [], className: '', title: '', hidden: false, textContent: '',
        append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; } });
    return { elements, byId: id => (elements[id] ??= make('div')),
        document: { createElement: make, createTextNode: text => ({ text }) } };
}

await check('The popup shows the saved filter count, and the profile picker only once there is a second profile', async () => {
    const { savedFilterCount } = await import('../src/shared/filter-summary.js');
    const { elements, byId } = popupElements();
    const sandbox = { message, byId, closed: false, savedFilterCount, profileClient: { state: null } };
    vm.runInContext(productionFunctions('../src/popup/popup.js', ['renderFilterSummary']), vm.createContext(sandbox));
    sandbox.renderFilterSummary({ profiles: [{ id: 'default' }], snapshot: { filters: { blockedCountries: ['india'] }, settings: { defaultAvatar: 1 } } });
    assert.equal(elements['profile-picker-host'].hidden, true, 'One profile: nothing to pick');
    assert.equal(elements['saved-count'].textContent, '2 saved');
    sandbox.renderFilterSummary({ profiles: [{ id: 'default' }, { id: 'work' }], snapshot: { filters: {}, settings: {} } });
    assert.equal(elements['profile-picker-host'].hidden, false);
    assert.equal(elements['saved-count'].textContent, 'None yet');
    sandbox.renderFilterSummary({ profiles: [], snapshot: null });
    assert.equal(elements['saved-count'].textContent, '', 'No count before the profile loads');
});

await check('The popup reports caught posts with the locations they came from most, and says so when statistics are empty or unavailable', async () => {
    const { rankedPlaces, sinceLabel } = await import('../src/shared/filter-summary.js');
    const { elements, byId, document } = popupElements();
    const sandbox = { message, byId, document, closed: false, rankedPlaces, sinceLabel,
        flagImageUrl: key => (key === 'south asia' ? null : `flag:${key}`), dialogIcon: name => ({ icon: name, children: [] }) };
    vm.runInContext(productionFunctions('../src/popup/popup.js', ['renderCaught']), vm.createContext(sandbox));
    const text = () => [elements['caught-number'].textContent, elements['caught-label'].textContent, elements['caught-since'].textContent];
    const since = Date.now() - 86400000;

    sandbox.renderCaught(null);
    assert.deepEqual(text(), ['–', 'posts caught', 'Statistics are unavailable right now.']);
    assert.equal(elements['caught-places'].hidden, true);

    sandbox.renderCaught({ totalPosts: 0, since, countryCounts: { India: 3 } });
    assert.deepEqual(text(), ['0', 'posts caught', 'Posts your filters catch on X are counted here.']);
    assert.equal(elements['caught-places'].hidden, true, 'No locations without caught posts');

    sandbox.renderCaught({ totalPosts: 1, since, countryCounts: { India: 1 } });
    assert.deepEqual(text(), ['1', 'post caught', `from 1 location ${sinceLabel(since)}`]);

    sandbox.renderCaught({ totalPosts: 5, since, countryCounts: { Unknown: 5 } });
    assert.deepEqual(text(), ['5', 'posts caught', sinceLabel(since)], 'Unknown locations are not counted');
    assert.equal(elements['caught-places'].hidden, true);

    sandbox.renderCaught({ totalPosts: 123, since: 0,
        countryCounts: { India: 50, 'United States': 29, 'South Asia': 24, Vietnam: 8, Thailand: 7, Japan: 5, Unknown: 9 } });
    assert.equal(text()[2], 'from 6 locations', 'Without a valid start date the line still counts the locations');
    const items = elements['caught-places'].children;
    assert.equal(elements['caught-places'].hidden, false);
    assert.deepEqual(items.map(item => [item.children[1].textContent, item.children[2].textContent]),
        [['India', '50'], ['United States', '29'], ['South Asia', '24'], ['Vietnam', '8']], 'The top four, named, with no overflow item');
    assert.equal(items[0].children[0].src, 'flag:india');
    assert.equal(items[2].children[0].children[0].icon, 'map', 'A region has no flag');
    assert.equal(items[1].title, 'United States: 29 posts');
});

if (failures) {
    console.log(`\n${failures} popup-mode group(s) failed.`);
    process.exit(1);
}
console.log(`\n${groups} popup-mode groups passed.`);
