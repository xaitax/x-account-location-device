/**
 * Issue #87: X rate limits each signed-in account. Page-side limits must reach the
 * popup and pause every tab of that account, without affecting other accounts.
 * Runs the real worker and production functions in sandboxes; no network or browser.
 */
import { message } from './locale-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import process from 'node:process';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { parseAst } from 'rollup/parseAst';
import { MESSAGE_TYPES } from '../src/shared/constants.js';
import { createProfileClient } from '../src/shared/profile-client.js';

const A = '111', B = '222';
const MINUTE = 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Objects built inside a VM context have that context's prototypes.
const plain = value => JSON.parse(JSON.stringify(value));
let groups = 0, failures = 0;
async function check(name, run) {
    try {
        await run();
        groups++;
        console.log(`PASS ${name}`);
    } catch (error) {
        failures++;
        console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`);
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

const workerBundle = await rollup({ input: fileURLToPath(new URL('../src/background/service-worker.js', import.meta.url)) });
const { output } = await workerBundle.generate({ format: 'iife', name: 'WorkerUnderTest' });
await workerBundle.close();

function workerHarness(memory = {}) {
    const xRequests = [];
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
            getManifest: () => ({ version: '4.4.0' }), getURL: path => 'extension://' + path, async sendMessage() {} },
        tabs: { async query() { return []; }, async create() {}, async sendMessage() {} }
    };
    const context = vm.createContext({ browser, URL, URLSearchParams, TextEncoder, crypto: webcrypto, Response, Headers,
        AbortController, console: { log() {}, warn() {}, error() {}, debug() {} }, setInterval: () => 1, clearInterval() {},
        // A pending cache-save timer should not keep this test process alive.
        setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
        fetch: async url => {
            if (/\/\/(?:api\.)?x\.com\//.test(String(url))) xRequests.push(String(url));
            return new Response('{}', { status: 404 });
        } });
    vm.runInContext(output[0].code, context);
    const send = message => context.WorkerUnderTest.handleMessage(fromJSON(message));
    return {
        memory, xRequests, send,
        fromTab: (accountId, type, payload = {}) => send({ type, payload, profileContext: { accountId, profileId: 'default' } }),
        status: accountId => send({ type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS, ...(accountId === undefined ? {} : { payload: { accountId } }) }),
        lookup: (accountId, screenName = 'sample') => send({ type: MESSAGE_TYPES.FETCH_USER_INFO,
            payload: { screenName, csrfToken: 'csrf' }, profileContext: { accountId, profileId: 'default' } })
    };
}

const report = (h, accountId, retryAfter) => h.fromTab(accountId, MESSAGE_TYPES.REPORT_RATE_LIMIT, { retryAfter });

await check('A limit X returned to one tab reaches the popup for that account', async () => {
    const h = workerHarness();
    const reset = Date.now() + 15 * MINUTE;
    assert.equal((await report(h, A, reset)).success, true);
    const status = await h.status(A);
    assert.equal(status.isRateLimited, true);
    assert.equal(status.resetTime, reset);
    assert.ok(status.remainingMs > 14 * MINUTE && status.remainingMs <= 15 * MINUTE);
});

await check('Every tab of the limited account pauses without contacting X; other accounts continue', async () => {
    const h = workerHarness();
    const reset = Date.now() + 15 * MINUTE;
    await report(h, A, reset);
    const paused = await h.lookup(A);
    assert.equal(paused.success, false);
    assert.equal(paused.code, 'RATE_LIMITED');
    assert.equal(paused.retryAfter, reset);
    assert.equal((await h.lookup(B)).code, 'PAGE_CONTEXT_REQUIRED');
    assert.equal((await h.status(B)).isRateLimited, false);
    assert.equal(h.xRequests.length, 0);
});

await check('A page miss suppresses timeline and hover lookups only for that viewer, until fresh data arrives', async () => {
    const h = workerHarness();
    const retryAfter = Date.now() + MINUTE;
    const payload = { screenName: 'Sample', code: 'NOT_FOUND', retryAfter };
    assert.equal((await h.fromTab(A, MESSAGE_TYPES.REPORT_LOOKUP_MISS, payload)).success, true);
    assert.equal((await h.lookup(A)).retryAfter, retryAfter);
    const hover = await h.fromTab(A, MESSAGE_TYPES.FETCH_HOVERCARD_INFO, { screenName: 'SAMPLE' });
    assert.equal(hover.code, 'NOT_FOUND');
    assert.equal((await h.lookup(B)).code, 'PAGE_CONTEXT_REQUIRED');
    for (const patch of [{ screenName: 'bad handle' }, { code: 'TIMEOUT' }, { retryAfter: 1 }]) {
        assert.equal((await h.fromTab(A, MESSAGE_TYPES.REPORT_LOOKUP_MISS, { ...payload, ...patch })).success, false);
    }
    await h.fromTab(B, MESSAGE_TYPES.SET_CACHE, { screenName: 'sample',
        data: { location: 'Japan', device: 'Web', timestamp: Date.now(), fromCloud: false } });
    assert.equal((await h.lookup(A)).data.location, 'Japan');
    assert.equal(h.xRequests.length, 0);
});

await check('Accounts already in the cache still resolve during a pause', async () => {
    const h = workerHarness();
    const stored = await h.fromTab(A, MESSAGE_TYPES.SET_CACHE, { screenName: 'cached',
        data: { location: 'Switzerland', device: 'Web', locationAccurate: true, timestamp: Date.now(), fromCloud: false } });
    assert.equal(stored.success, true);
    await report(h, A, Date.now() + 15 * MINUTE);
    const cached = await h.lookup(A, 'cached');
    assert.equal(cached.success, true);
    assert.equal(cached.data.location, 'Switzerland');
});

await check('A report sent through a tab’s real profile client reaches the popup and Settings', async () => {
    for (const readyFirst of [true, false]) {
        const h = workerHarness();
        const transport = async message => JSON.parse(JSON.stringify(await h.send(message)));
        const tab = createProfileClient({ transport, getAccountId: () => A });
        // A tab always binds its X account first; its profile may still be loading.
        const binding = tab.bindAccount(A);
        if (readyFirst) await binding;
        const reset = Date.now() + 15 * MINUTE;
        const sent = await tab.send({ type: MESSAGE_TYPES.REPORT_RATE_LIMIT, payload: { retryAfter: reset } });
        assert.equal(sent?.success, true, `report accepted (${readyFirst ? 'ready' : 'profile still loading'} tab)`);
        await binding;
        const popup = createProfileClient({ transport });
        await popup.initialize({ accountId: A });
        const status = await h.status(popup.state.ready ? popup.state.accountId : null);
        assert.equal(status.resetTime, reset, 'popup on the same X account');
        assert.equal((await h.send({ type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS })).resetTime, reset, 'Settings page');
        tab.dispose(); popup.dispose();
    }
});

await check('A popup opened outside X shows the latest limit of any account', async () => {
    const h = workerHarness();
    const reset = Date.now() + 10 * MINUTE;
    await report(h, B, reset);
    for (const status of [await h.status(), await h.status(null)]) {
        assert.equal(status.isRateLimited, true);
        assert.equal(status.resetTime, reset);
    }
    assert.equal((await h.status(A)).isRateLimited, false);
});

await check('The pause survives a background restart and page reloads', async () => {
    const h = workerHarness();
    const reset = Date.now() + 15 * MINUTE;
    await report(h, A, reset);
    const restarted = workerHarness(h.memory);
    assert.equal((await restarted.status(A)).resetTime, reset);
    assert.equal((await restarted.lookup(A)).code, 'RATE_LIMITED');
});

await check('Expired, malformed and excessive reports cannot pause lookups', async () => {
    const h = workerHarness();
    for (const retryAfter of [Date.now() - 1000, 'soon', null, Number.NaN, -1]) await report(h, A, retryAfter);
    assert.equal((await h.status(A)).isRateLimited, false);
    assert.equal((await h.lookup(A)).code, 'PAGE_CONTEXT_REQUIRED');
    await report(h, A, Date.now() + 7 * 24 * 60 * MINUTE);
    const capped = await h.status(A);
    assert.equal(capped.isRateLimited, true);
    assert.ok(capped.remainingMs <= 60 * MINUTE, 'A single report pauses an account for at most an hour');
});

await check('A later report extends a pause; an earlier one never shortens it', async () => {
    const h = workerHarness();
    const later = Date.now() + 15 * MINUTE;
    await report(h, A, Date.now() + 5 * MINUTE);
    await report(h, A, later);
    await report(h, A, Date.now() + 2 * MINUTE);
    assert.equal((await h.status(A)).resetTime, later);
});

await check('Lookups resume as soon as the reset time passes', async () => {
    const h = workerHarness();
    await report(h, A, Date.now() + 60);
    assert.equal((await h.lookup(A)).code, 'RATE_LIMITED');
    await sleep(90);
    assert.equal((await h.status(A)).isRateLimited, false);
    assert.equal((await h.lookup(A)).code, 'PAGE_CONTEXT_REQUIRED');
});

// The content session reports limits from its own page lookups.
const pageLookup = productionFunctions('../src/content/content-script.js', ['fetchUserInfoViaPage']);
function contentHarness({ viewerAfter = 'id:111' } = {}) {
    const listeners = new Map(), sent = [];
    let viewer = 'id:111';
    const session = {
        disposed: false,
        listen(target, type, listener) { listeners.set(type, listener); return () => listeners.delete(type); },
        delay() { return () => {}; },
        add() { return () => {}; }
    };
    const sandbox = {
        session, MESSAGE_TYPES, profileClient: { state: { generation: 1, accountId: A } },
        readFollowingViewer: () => viewer,
        cancelledResponse: () => ({ success: false, code: 'CANCELLED' }),
        sendMessage: async message => { sent.push(message); return { success: true }; },
        window: { dispatchEvent: event => { sandbox.lastRequest = JSON.parse(event.detail); } },
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        Date, Math, JSON, Promise
    };
    vm.runInContext(pageLookup, vm.createContext(sandbox));
    return {
        sent,
        async run(result) {
            const pending = sandbox.fetchUserInfoViaPage('sample');
            viewer = viewerAfter;
            listeners.get('x-posed-fetch-user-info-result')({ detail: JSON.stringify({ id: sandbox.lastRequest.id, ...result }) });
            const response = await pending;
            await sleep(0);
            return response;
        }
    };
}

await check('A page lookup that X rate-limits is reported with its reset time', async () => {
    const h = contentHarness();
    const retryAfter = Date.now() + 15 * MINUTE;
    const response = await h.run({ success: false, code: 'RATE_LIMITED', retryAfter });
    assert.equal(response.code, 'RATE_LIMITED', 'The caller still receives the page result');
    assert.deepEqual(plain(h.sent), [{ type: MESSAGE_TYPES.REPORT_RATE_LIMIT, payload: { retryAfter } }]);
});

await check('Page miss reports preserve the deadline and never cross viewer changes', async () => {
    const retryAfter = Date.now() + MINUTE;
    const result = { success: false, code: 'PARSE_ERROR', retryAfter };
    const h = contentHarness();
    await h.run(result);
    assert.deepEqual(plain(h.sent), [{ type: MESSAGE_TYPES.REPORT_LOOKUP_MISS,
        payload: { screenName: 'sample', code: result.code, retryAfter } }]);
    const switched = contentHarness({ viewerAfter: 'id:222' });
    await switched.run(result);
    assert.deepEqual(switched.sent, []);
});

await check('Successful, failed and cross-account page lookups report nothing without a valid deadline', async () => {
    for (const result of [{ success: true, data: { location: 'Japan' } }, { success: false, code: 'NOT_FOUND' },
        { success: false, code: 'RATE_LIMITED', retryAfter: null }]) {
        const h = contentHarness();
        await h.run(result);
        assert.deepEqual(h.sent, []);
    }
    const switched = contentHarness({ viewerAfter: 'id:222' });
    const response = await switched.run({ success: false, code: 'RATE_LIMITED', retryAfter: Date.now() + MINUTE });
    assert.equal(response.code, 'CANCELLED');
    assert.deepEqual(switched.sent, [], 'A limit is never attributed to the account the tab switched to');
});

// The popup asks for the account of the tab it was opened from.
const popupStatus = productionFunctions('../src/popup/popup.js', ['loadRateLimitStatus']);
async function popupRequest(state) {
    const requests = [];
    const sandbox = { MESSAGE_TYPES, closed: false, rateStatus: null, renderRateLimit() {}, profileClient: { state },
        browserAPI: { runtime: { async sendMessage(message) { requests.push(message); return { isRateLimited: false }; } } } };
    vm.runInContext(`let closed = false, rateStatus = null;\n${popupStatus}`, vm.createContext(sandbox));
    await sandbox.loadRateLimitStatus();
    return plain(requests[0]);
}

await check('The popup asks for the rate limit of the X account it was opened on', async () => {
    assert.deepEqual(await popupRequest({ ready: true, accountId: A }),
        { type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS, payload: { accountId: A } });
    assert.deepEqual(await popupRequest({ ready: false, accountId: A }),
        { type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS, payload: { accountId: null } });
});

// The popup shows a small status indicator beside the version.
const popupRender = productionFunctions('../src/popup/popup.js', ['renderRateLimit']);
function indicator({ status, settings = { enabled: true }, settingsLoaded = true }) {
    const elements = { 'api-status': { hidden: true, dataset: {}, title: '' }, 'api-status-text': { textContent: '' } };
    const sandbox = { message, byId: id => elements[id], Date, Math, Number };
    vm.runInContext(`let rateStatus = ${JSON.stringify(status ?? null)}, settings = ${JSON.stringify(settings)},
        settingsLoaded = ${settingsLoaded};\n${popupRender}\nrenderRateLimit();`, vm.createContext(sandbox));
    const element = elements['api-status'];
    return { hidden: element.hidden, state: element.dataset.state, text: elements['api-status-text'].textContent, title: element.title };
}

await check('The popup indicator reports healthy and limited lookups in a few words', async () => {
    const ok = indicator({ status: { isRateLimited: false, resetTime: null, remainingMs: null } });
    assert.deepEqual([ok.hidden, ok.state, ok.text], [false, 'ok', 'API OK']);
    const limited = indicator({ status: { isRateLimited: true, resetTime: Date.now() + 14.2 * MINUTE, remainingMs: 14.2 * MINUTE } });
    assert.deepEqual([limited.hidden, limited.state, limited.text], [false, 'limited', 'API limited · 15 min']);
    assert.match(limited.title, /X is limiting lookups/);
    const ending = indicator({ status: { isRateLimited: true, resetTime: Date.now() - 1, remainingMs: 0 } });
    assert.equal(ending.text, 'API limited');
});

await check('The popup indicator stays hidden until the status is known or while X-Posed is paused', async () => {
    assert.equal(indicator({ status: null }).hidden, true, 'never claim health before a status read');
    assert.equal(indicator({ status: { isRateLimited: true, remainingMs: MINUTE }, settings: { enabled: false } }).hidden, true);
});

// The on-page toast announces each limit once instead of every minute.
const announcer = () => {
    const toasts = [];
    const sandbox = { showRateLimitToast: text => toasts.push(text), TIMING: { RATE_LIMIT_TOAST_COOLDOWN_MS: MINUTE }, Date, Number };
    vm.runInContext(`let announcedRateLimitReset = 0;\n${productionFunctions('../src/content/observer.js', ['announceRateLimit'])}`,
        vm.createContext(sandbox));
    return { toasts, announce: sandbox.announceRateLimit };
};

await check('Each X rate limit is announced once per tab, and a new limit is announced again', async () => {
    const { toasts, announce } = announcer();
    const sandbox = { announceRateLimit: announce };
    const first = Date.now() + 15 * MINUTE;
    for (let lookup = 0; lookup < 20; lookup++) sandbox.announceRateLimit(first, '15 mins');
    assert.deepEqual(toasts, ['15 mins'], 'one toast for all lookups in the same limit');
    sandbox.announceRateLimit(first - MINUTE, '14 mins');
    assert.equal(toasts.length, 1, 'a capped or earlier reset of the same limit stays quiet');
    sandbox.announceRateLimit(first + 20 * MINUTE, '20 mins');
    assert.deepEqual(toasts, ['15 mins', '20 mins'], 'a later limit is a new limit');
    const unknown = announcer();
    unknown.announce(Number.NaN, '');
    unknown.announce(Number.NaN, '');
    assert.deepEqual(unknown.toasts, ['a few minutes'], 'an unknown reset warns once, not on every lookup');
});

if (failures) {
    console.log(`\n${failures} rate-limit regression group(s) failed.`);
    process.exit(1);
}
console.log(`\n${groups} rate-limit regression groups passed. No network requests made.`);
