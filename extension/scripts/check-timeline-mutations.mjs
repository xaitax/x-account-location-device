/** Exercise the production scheduling callbacks independently of X content and wall time. */
import assert from 'node:assert/strict';
import { COMBINED_USER_SELECTOR, watchTimeline } from '../src/content/timeline-mutations.js';

let deliver, disconnected = false, id = 0;
const frames = new Map(), timers = new Map();
globalThis.window = new EventTarget();
globalThis.document = { body: {} };
globalThis.location = { pathname: '/' };
globalThis.Node = { ELEMENT_NODE: 1 };
globalThis.MutationObserver = class {
    constructor(notify) { deliver = notify; }
    observe(root, options) {
        assert.equal(root, document.body);
        assert.equal(options.characterData, true);
        assert.ok(options.attributeFilter.includes('lang'));
    }
    disconnect() { disconnected = true; }
};
globalThis.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
globalThis.cancelAnimationFrame = frame => frames.delete(frame);
globalThis.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
globalThis.clearTimeout = timer => timers.delete(timer);
const fireFrame = () => {
    const work = [...frames.values()];
    frames.clear();
    for (const fn of work) fn();
};
const fireDelay = delay => {
    for (const [key, timer] of timers) {
        if (timer.delay !== delay) continue;
        timers.delete(key);
        timer.fn();
    }
};

let scans = 0, contexts = 0, enabled = true;
const seen = [];
const stop = watchTimeline({
    getFilters: () => ({ settings: {} }), isEnabled: () => enabled,
    scanPage: () => scans++, refreshContext: () => contexts++,
    needsProcessing: () => true, queue: item => seen.push(item)
});
assert.equal(scans, 1, 'The first scan runs without waiting for the first frame');
const element = { nodeType: 1, closest: () => null, matches: selector => selector === COMBINED_USER_SELECTOR, isConnected: true };
const addition = { type: 'childList', target: element, addedNodes: [element], removedNodes: [] };
deliver([addition, addition]);
fireFrame();
fireDelay(50);
assert.deepEqual([scans, contexts, seen.length], [2, 1, 0], 'A context scan subsumes pending insertions');
deliver([addition, addition]);
fireDelay(50);
assert.deepEqual(seen, [element], 'One delayed job per connected element');
deliver([addition]);
element.isConnected = false;
fireDelay(50);
assert.equal(seen.length, 1);
element.isConnected = true;
deliver([addition]);
enabled = false;
fireDelay(50);
assert.equal(seen.length, 1);
enabled = true;
location.pathname = '/next';
deliver([addition]);
deliver([addition]);
assert.equal(frames.size, 1);
fireFrame();
assert.deepEqual([scans, contexts], [3, 2]);
deliver([addition]);
stop();
assert.equal(disconnected, true);
assert.equal(frames.size, 0);
assert.equal(timers.size, 0);
console.log('PASS immediate discovery, coalesced scans, disconnected elements, disable and teardown');
