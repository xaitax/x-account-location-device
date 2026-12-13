/** Exercise the real queue against an in-process transport. Never use the configured server. */
import assert from 'node:assert/strict';
import { CACHE_CONFIG } from '../src/shared/constants.js';
globalThis.browser = { storage: { local: { set: async () => {}, get: async () => ({}) } } };
const { default: client } = await import('../src/background/cloud-cache.js');
client.apiUrl = 'https://fixture.invalid';
client.refreshServerStats = async () => null;
client.saveStats = () => {};
const sent = [];
globalThis.fetch = async (url, { body }) => {
    sent.push({ url, body });
    return { ok: true, json: async () => body ? { accepted: 0 } : { results: {}, misses: [] } };
};
await client.setEnabled(true);
const account = { location: 'Japan', device: 'Web', timestamp: Date.now(), locationAccurate: true };
const pending = client.lookup(['one']);
assert.equal(client.lookup(['two']), pending, 'one Promise per batch');
await client.contribute('one', account);
await client.setEnabled(false);
assert.equal((await pending).size, 0);
await client.batch.executeBatchedLookup();
await client.flushContributions();
assert.equal(sent.length, 0, 'Turning off sharing settles and discards pending batches');
await client.setEnabled(true);
const fresh = client.lookup(['One', 'one']);
await client.batch.executeBatchedLookup();
assert.equal((await fresh).size, 0);
assert.equal(sent[0].url, 'https://fixture.invalid/lookup?users=one');
await client.contribute('one', account);
await client.flushContributions();
assert.deepEqual(JSON.parse(sent[1].body), { entries: { one: { l: 'Japan', d: 'Web', a: true } } });
assert.equal(client.getStats().contributions, 0);
assert.equal(client.recentContributions.has('one'), false);
const bulk = await client.bulkSync({ one: account });
assert.deepEqual([bulk.synced, bulk.skipped], [0, 1]);

await client.contribute('old', account);
client.contributionQueue.get('old').timestamp = Date.now() - CACHE_CONFIG.EXPIRY_MS;
await client.flushContributions();
assert.equal(sent.length, 3, 'Expired records stay out of the retry queue');

let started = 0;
globalThis.fetch = async (_url, { signal }) => new Promise((_, reject) => {
    started++;
    signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
});
await client.contribute('three', account);
const sending = client.flushContributions();
const waiting = client.lookup(['three']);
const lookup = client.batch.executeBatchedLookup();
await Promise.resolve();
assert.equal(started, 2);
await client.setEnabled(false);
await client.setEnabled(true);
await Promise.all([sending, lookup]);
assert.equal((await waiting).size, 0);
assert.equal(client.contributionQueue.size, 0);
assert.equal(client.getStats().errors, 0);
console.log('PASS lookup batching, opt-out cancellation, retry expiry and zero accepted counts');
