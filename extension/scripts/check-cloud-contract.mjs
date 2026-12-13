/** Verify wire behavior without contacting X or the production Worker. */
import assert from 'node:assert/strict';
import { CACHE_CONFIG, CLOUD_CACHE_CONFIG, STORAGE_KEYS } from '../src/shared/constants.js';
const writes = [];
globalThis.browser = { storage: { local: { get: async () => ({}), set: async value => writes.push(value) } } };
const { default: client } = await import('../src/background/cloud-cache.js');
const { settings } = await import('../src/shared/storage.js');
client.apiUrl = 'https://local.invalid';
client.saveStats = () => {};
client.enabled = true;
const t = Math.floor(Date.now() / 1000);
const good = { t, l: 'Japan', d: 'Web', a: false, af: 'Publisher', id: '1234', uc: 0, c: 1600000000 };
const reply = value => ({ ok: true, json: async () => value });
const requests = [];
globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return reply({
        results: {
            One: good, ONE: { ...good, l: 'Duplicate' }, unrelated: good,
            stale: { ...good, t: t - CACHE_CONFIG.EXPIRY_MS / 1000 },
            invalid: { ...good, t: t + 3600 },
            partial: { ...good, c: Number.MAX_SAFE_INTEGER, id: 'bad', af: '', uc: -1 },
            empty: { t, l: ' ' }
        },
        misses: ['one', 'one', 'stale', 'unrelated']
    });
};
const waiting = client.lookup(['one', 'ONE', 'stale', 'invalid', 'partial', 'empty', 'missing']);
await client.batch.executeBatchedLookup();
const results = await waiting;
assert.deepEqual([...results.keys()], ['one', 'partial']);
assert.equal(results.get('one').location, 'Japan');
assert.equal(results.get('one').timestamp, t * 1000);
assert.equal(results.get('one').locationAccurate, false);
assert.deepEqual(results.get('one').meta, {
    partial: true, affiliate: { name: 'Publisher' }, affiliateUsername: null,
    restId: '1234', createdAt: new Date(good.c * 1000).toISOString(), usernameChanges: 0
});
assert.equal(results.get('partial').meta, undefined);
assert.deepEqual([...client.recentContributions.keys()], ['one']);
assert.equal(client.stats.hits, 2);
assert.equal(client.stats.misses, 4);
assert.equal(client.stats.errors, 0);

// Only the truly unrelated key should count. Don't disclose the returned handle.
const warnings = [];
const originalWarn = console.warn;
try {
    console.warn = (...args) => warnings.push(args);
    for (const enabled of [false, true]) {
        settings.settings.debugMode = enabled;
        await client.fetchLookup(['one', 'stale', 'invalid', 'partial', 'empty', 'missing']);
        assert.equal(warnings.length, Number(enabled));
    }
} finally {
    console.warn = originalWarn;
    settings.settings.debugMode = false;
}
assert.match(warnings[0][0], /#23/);
assert.equal(warnings[0][1], 1);
assert.ok(!JSON.stringify(warnings).includes('unrelated'));

// Renewals move to the tail. Purging stops at the first live entry without
// revisiting the full history on every contribution.
const day = 24 * 60 * 60 * 1000;
client.recentContributions.clear();
client.rememberContribution('repeat', 10);
client.rememberContribution('expired', 20);
client.rememberContribution('retained', 30);
client.rememberContribution('repeat', 40);
client.rememberContribution('new', day + 25);
assert.deepEqual([...client.recentContributions.keys()], ['retained', 'repeat', 'new']);
client.recentContributions.clear();

const account = { location: 'Japan', device: 'Web', timestamp: Date.now(),
    meta: { name: 'Private', affiliateUsername: 'Publisher', restId: '1234', usernameChanges: 0, createdAt: '2020-01-01' } };
await client.contribute('deviceonly', { ...account, location: null });
await client.contribute('cloud', { ...account, fromCloud: true });
assert.equal(client.contributionQueue.size, 0);
const bodies = [];
globalThis.fetch = async (_url, { body }) => {
    const { entries } = JSON.parse(body);
    bodies.push(entries);
    return reply({ accepted: Object.keys(entries).length });
};
await client.contribute('local', account);
await client.flushContributions();
assert.deepEqual(bodies[0].local, { l: 'Japan', d: 'Web', a: true, af: 'Publisher', id: '1234', c: 1577836800, uc: 0 });
await client.bulkSync({ local: account });
assert.deepEqual(bodies[1].local, { l: 'Japan', d: 'Web', a: true }, 'Manual sync shares only the original fields');

const n = CLOUD_CACHE_CONFIG.CONTRIBUTE_BATCH_SIZE;
client.backoffUntil = Date.now() + 60000;
for (let i = 0; i < n + 2; i++) await client.contribute('person' + i, account);
client.backoffUntil = 0;
await client.flushContributions();
await client.flushContributions();
assert.deepEqual(bodies.slice(2).map(entries => Object.keys(entries).length), [n, 2]);
assert.equal(client.contributionQueue.size, 0);

let failedUpload;
globalThis.fetch = async () => new Promise(done => { failedUpload = done; });
await client.contribute('updating', account);
const failed = client.flushContributions();
await Promise.resolve();
await client.contribute('updating', { ...account, location: 'France' });
failedUpload({ ok: false, status: 503 });
await failed;
assert.equal(client.contributionQueue.get('updating').entry.l, 'France');
assert.ok(client.backoffUntil > Date.now());
assert.equal(client.stats.errors, 1);
client.cancelPending();
client.recordSuccess();

let release, signal;
globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Promise(resolve => { release = resolve; });
};
const stats = client.refreshServerStats();
await Promise.resolve();
await client.setEnabled(false);
assert.equal(signal.aborted, true);
release(reply({ totalEntries: 42 }));
await stats;
assert.equal(client.getCachedServerStats(), null);
assert.ok(!writes.some(record => STORAGE_KEYS.CLOUD_SERVER_STATS in record));
console.log('PASS cloud key matching, timestamps, optional fields, bounded retries and stats cancellation');
