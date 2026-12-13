import assert from 'node:assert/strict';
import { HandleCache } from '../src/shared/lru-cache.js';
import { LookupMissCache } from '../src/shared/lookup-misses.js';
import { LookupQueue, VisibilityQueue, watchNavigation, lookupRetryAt } from '../src/content/timeline-scheduler.js';

for (const code of ['TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMITED']) {
    assert.equal(lookupRetryAt({ code }, 100), 60100);
}
assert.equal(lookupRetryAt({ code: 'RATE_LIMITED', retryAfter: 500 }, 100), 500);
assert.equal(lookupRetryAt({ code: 'NOT_FOUND' }, 100), 300100);
assert.equal(lookupRetryAt({ code: 'PARSE_ERROR' }, 100), 120100);
const misses = new LookupMissCache(2);
const miss = misses.record('A', 'Name', { code: 'NOT_FOUND' }, 100);
assert.equal(misses.get('B', 'name', 101), null);
assert.equal(lookupRetryAt(misses.get('A', 'NAME', 300000), 300000), miss.retryAfter);
assert.equal(misses.get('A', 'name', miss.retryAfter), null);
assert.equal(misses.record('A', 'name', miss, miss.retryAfter + 1), null);
assert.equal(misses.record('A', 'name', { code: 'RATE_LIMITED' }, 100), null);
for (const name of ['a', 'b', 'c']) misses.record('A', name, { code: 'PARSE_ERROR' }, 100);
assert.equal(misses.get('A', 'a', 101), null, 'Bound memory even before expiry');
const cache = new HandleCache(2);
cache.set('One', 'older');
cache.set('ONE', 'newer');
assert.equal(cache.size, 1);
assert.equal(cache.get('one'), 'newer');
cache.set('Two', null);
assert.equal(cache.has('TWO'), true);
assert.equal(cache.peek('oNe'), 'newer');
assert.equal(cache.set('Three', 'next'), 'one', 'Read-only relation checks do not promote entries');
assert.equal(cache.delete('tWo'), true);

const queue = new LookupQueue(2);
const first = queue.acquire('first');
const waiter = queue.acquire('FIRST');
assert.equal(waiter.wait, first.wait);
assert.equal(waiter.finish, undefined);
let cleaned = 0;
first.cleanup = () => cleaned++;
first.finish({ retryAt: 123 });
first.finish({ retryAt: 0 });
assert.deepEqual(await waiter.wait, { retryAt: 123 });
assert.equal(cleaned, 1);

const old = queue.acquire('first');
const second = queue.acquire('second');
queue.acquire('third');
assert.equal(old.cancelled, true);
assert.equal(queue.canRecover('first', old), false, 'Eviction is final');
assert.deepEqual(await old.wait, { cancelled: true });
const replacement = queue.acquire('first');
old.finish({});
assert.equal(queue.acquire('first').wait, replacement.wait);
assert.equal(second.cancelled, true);
const previous = queue.generation;
queue.clear();
assert.notEqual(queue.generation, previous);
assert.equal(replacement.cancelled, true);
assert.equal(queue.entries.size, 0);
const timed = new LookupQueue(1, 1);
const slow = timed.acquire('slow');
assert.deepEqual(await slow.wait, { cancelled: true });
assert.equal(slow.cancelled, true);
assert.ok(timed.canRecover('SLOW', slow));
const next = timed.acquire('Slow');
assert.equal(timed.canRecover('slow', slow), false, 'A replacement fences off the expired owner');
await next.wait;
timed.clear();
assert.equal(timed.canRecover('slow', next), false, 'Profile switches invalidate late replies');

const targets = new Set();
globalThis.IntersectionObserver = class {
    constructor(notify, options) {
        this.notify = notify;
        assert.equal(options.rootMargin, '200px');
    }
    observe(target) { assert.equal(targets.has(target), false); targets.add(target); }
    unobserve(target) { targets.delete(target); }
    disconnect() { targets.clear(); }
};
const processed = [];
const visible = new VisibilityQueue(2);
const [a, b, c] = Array.from({ length: 3 }, () => ({ dataset: {}, isConnected: true }));
visible.start(row => processed.push(row));
const notify = visible.observer.notify;
for (const row of [a, b, b, c]) visible.add(row);
assert.deepEqual([...targets], [b, c]);
b.isConnected = false;
const intersect = target => ({ target, isIntersecting: true });
notify([a, b, c, c].map(intersect));
assert.equal(processed.length, 1);
assert.equal(processed[0], c);
visible.stop();
visible.start(row => processed.push(row));
visible.add(c);
notify([intersect(c)]);
assert.equal(processed.length, 1);
visible.observer.notify([intersect(c)]);
assert.equal(processed.length, 2);
visible.stop();

globalThis.location = { pathname: '/' };
globalThis.window = new EventTarget();
const scheduled = new Map();
globalThis.setTimeout = (callback, delay) => { scheduled.set(delay, callback); return delay; };
globalThis.clearTimeout = id => scheduled.delete(id);
let hits = 0;
const navigation = watchNavigation(() => hits++);
navigation.check();
assert.equal(hits, 0);
location.pathname = '/two';
window.dispatchEvent(new Event('popstate'));
navigation.check();
assert.equal(hits, 1);
assert.deepEqual([...scheduled.keys()], [150, 600, 1500]);
navigation.stop();
location.pathname = '/three';
window.dispatchEvent(new Event('popstate'));
assert.equal(hits, 1);
assert.equal(scheduled.size, 0);
console.log('PASS lookup deduplication, cancellation, expiry, stale intersections and navigation cleanup');
