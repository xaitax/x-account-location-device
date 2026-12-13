/** Check the actual observer's ownership, redraw and persistence decisions. */
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, MESSAGE_TYPES } from '../src/shared/constants.js';
import { FILTER_SOURCES } from '../src/shared/filter-registry.js';

globalThis.browser = { runtime: { getURL: path => path }, storage: { local: { get: async () => ({}) } } };
globalThis.location = { pathname: '/home' };
globalThis.window = { location, addEventListener() {} };
globalThis.document = { body: {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
const { processElement, userInfoCache, resetProcessedElements } = await import('../src/content/observer.js');
const filters = { settings: DEFAULT_SETTINGS, ...Object.fromEntries(FILTER_SOURCES.map(s => [s.field, new Set()])) };
const getFilters = () => filters;
function author(handle) {
    return {
        handle, isConnected: true, dataset: {}, classList: { remove() {}, toggle() {} },
        closest: () => null, matches: () => false, hasAttribute: () => false, removeAttribute() {},
        querySelectorAll: () => [],
        querySelector(selector) {
            return selector === 'a[href^="/"]' ? { getAttribute: () => '/' + this.handle } : null;
        }
    };
}

// Trigger the real queue's deadline without a 30-second sleep.
const schedule = globalThis.setTimeout;
let expire;
globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms !== 30000) return schedule(callback, ms, ...args);
    expire = callback;
    return 0;
};
const success = location => ({ success: true, data: { location, timestamp: Date.now() } });
for (const scenario of ['worker', 'page', 'recycled', 'detached', 'newer', 'replaced', 'switched', 'lateFailure']) {
    const row = author(scenario);
    let release, writes = 0;
    const waiting = new Promise(resolve => { release = resolve; });
    const run = processElement(row, {
        getFilters,
        sendMessage: async message => {
            if (message.type === MESSAGE_TYPES.SET_CACHE) { writes++; return { success: true }; }
            return scenario === 'worker' ? waiting : { code: 'PAGE_CONTEXT_REQUIRED' };
        },
        fetchUserInfoViaPage: () => waiting
    });
    await Promise.resolve();
    expire();
    assert.equal(row.dataset.xProcessed, undefined, 'Timeout releases the row');
    if (scenario === 'recycled') row.handle = 'another';
    if (scenario === 'detached') row.isConnected = false;
    if (scenario === 'newer') userInfoCache.set(scenario, success('Germany').data);
    if (scenario === 'replaced') {
        await processElement(author(scenario), { getFilters, sendMessage: async () => ({ code: 'TIMEOUT' }) });
    }
    if (scenario === 'switched') resetProcessedElements(filters, true);
    release(scenario === 'lateFailure' ? { code: 'NETWORK_ERROR' } : success('Japan'));
    await run;
    const recovered = scenario === 'page' || scenario === 'worker';
    assert.equal(row.dataset.xCountry, recovered ? 'Japan' : '', scenario);
    assert.equal(userInfoCache.peek(scenario)?.location, recovered ? 'Japan' :
        scenario === 'newer' ? 'Germany' : undefined, scenario);
    assert.equal(writes, Number(scenario === 'page'), scenario);
    assert.equal(row.dataset.xRetryAfter, undefined, scenario);
}

const row = author('absent');
const retryAfter = Date.now() + 30000;
let calls = 0;
const check = () => processElement(row, { getFilters, sendMessage: async () => {
    calls++;
    return { code: 'NOT_FOUND', retryAfter };
} });
await check();
await check();
assert.equal(calls, 1);
assert.equal(row.dataset.xRetryAfter, String(retryAfter));
assert.equal(userInfoCache.has('absent'), false, 'Never pin an expiring miss as a permanent null');
userInfoCache.set('absent', success('Japan').data);
await check();
assert.equal(row.dataset.xCountry, 'Japan', 'A successful concurrent lookup overrides a pending retry');
assert.equal(row.dataset.xRetryAfter, undefined);
assert.equal(calls, 1);
console.log('PASS late answers, row recycling, replacement requests, account switches and deferred misses');
