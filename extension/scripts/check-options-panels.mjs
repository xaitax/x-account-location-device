import assert from 'node:assert/strict';
import { MESSAGE_TYPES } from '../src/shared/constants.js';
import { createLazyPanel } from '../src/options/lazy-panel.js';

const createStatisticsPanel = (host, isActive, load) => createLazyPanel({
    host, isActive, load, mount: ({ mountStatistics }, target) => mountStatistics(target), retryLabel: 'Try again'
});

const host = {
    setAttribute(name) { this[name] = true; },
    removeAttribute(name) { delete this[name]; },
    replaceChildren(button) { this.button = button; }
};
let mounts = 0, refreshes = 0, destroyed = 0, imports = 0, resolve;
const charts = {
    mountStatistics(target) {
        assert.equal(target, host);
        mounts++;
        return { refresh() { refreshes++; }, destroy() { destroyed++; } };
    }
};
let active = false;
const panel = createStatisticsPanel(host, () => active, () => {
    imports++;
    return new Promise(done => { resolve = done; });
});
await panel.refresh();
assert.equal(imports, 0, 'A hidden panel must not load for a cache clear or import');
active = true;
const first = Promise.all([panel.refresh(), panel.refresh()]);
assert.equal(imports, 1);
assert.equal(host['aria-busy'], true);
active = false;
resolve(charts);
await first;
assert.equal(mounts, 0, 'Navigation superseded the request');
assert.equal(host['aria-busy'], undefined);
active = true;
const reopen = panel.refresh();
resolve(charts);
await reopen;
await panel.refresh();
assert.deepEqual([imports, mounts, refreshes], [2, 1, 2]);
panel.destroy();
await panel.refresh();
assert.deepEqual([destroyed, refreshes], [1, 2]);

const closing = createStatisticsPanel(host, () => true, () => new Promise(done => { resolve = done; }));
const pending = closing.refresh();
closing.destroy();
resolve(charts);
await pending;
assert.equal(mounts, 1);

// Profile selection changes while an earlier editor is still loading.
let firstDone, secondDone;
const staleLoader = new Promise(done => { firstDone = done; });
const freshLoader = new Promise(done => { secondDone = done; });
const pendingLoads = [staleLoader, freshLoader];
const mounted = [];
const blocking = createLazyPanel({
    host, isActive: () => true, load: () => pendingLoads.shift(),
    mount: id => { mounted.push(id); return { destroy() { mounted.push('closed'); } }; }
});
const oldProfile = blocking.refresh();
blocking.reset();
const newProfile = blocking.refresh();
firstDone('old');
await oldProfile;
assert.equal(blocking.loading, true);
assert.equal(host['aria-busy'], true);
secondDone('current');
await newProfile;
assert.equal(blocking.loading, false);
assert.deepEqual(mounted, ['current']);
blocking.destroy();
assert.deepEqual(mounted, ['current', 'closed']);

globalThis.document = {
    getElementById() { return null; },
    createElement() { return { addEventListener(event, fn) { this[event] = fn; } }; }
};
let fail = true;
const retry = createStatisticsPanel(host, () => true, async () => {
    if (fail) throw new Error('Unavailable module');
    return charts;
});
await retry.refresh();
fail = false;
await host.button.click();
assert.equal(mounts, 2);
retry.destroy();

const requests = [];
globalThis.browser = { runtime: { sendMessage({ type }) {
    return new Promise(done => requests.push({ type, done }));
} } };
const { createCloudSettings } = await import('../src/options/cloud-settings.js');
const elements = {
    optCloudCache: new EventTarget(), btnSyncToCloud: new EventTarget(), cloudTotalEntries: {},
    cloudStatusIndicator: {}, cloudStatusText: {}, cloudUnconfigured: { style: {} },
    cloudStats: { style: {} }, cloudActions: { style: {} }
};
const status = createCloudSettings(elements, () => {});
const reply = { success: true, configured: true, enabled: true };
const stale = status();
const current = status(false);
requests[1].done(reply);
await current;
requests[0].done(reply);
await stale;
assert.equal(elements.optCloudCache.checked, false);
assert.equal(elements.cloudStats.style.display, 'none');
assert.equal(elements.cloudStatusText.textContent, 'Disabled');
assert.equal(requests.length, 2, 'An old status must not initiate a stats request after opt-out');
const enabled = status(true);
requests[2].done(reply);
await enabled;
assert.equal(elements.cloudActions.style.display, 'flex');
assert.equal(elements.cloudStatusText.textContent, 'Connected');
assert.equal(requests[3].type, MESSAGE_TYPES.GET_CLOUD_SERVER_STATS);
const disable = status(false);
requests[4].done(reply);
await disable;
requests[3].done({ success: true, serverStats: { totalEntries: 123 } });
await Promise.resolve();
assert.equal(elements.cloudTotalEntries.textContent, '-');
console.log('PASS lazy Statistics, concurrent navigation, load retry and out-of-order cloud status');
