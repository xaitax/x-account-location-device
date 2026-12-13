/** Deterministic transaction, restart and failure tests without a browser or network. */
import assert from 'node:assert/strict';
import { UserCacheStorage } from '../src/shared/user-cache.js';
import { AccountPersistence } from '../src/shared/account-persistence.js';
import { STORAGE_KEYS } from '../src/shared/constants.js';

class MemoryDisk {
    incremental = true;
    records = new Map();
    batches = [];
    async read() { return [...this.records.values()]; }
    async write(rows, reset) {
        this.batches.push({ reset, keys: rows.map(row => row.key) });
        if (this.wait) await this.wait;
        if (this.failure) {
            const error = this.failure;
            this.failure = null;
            throw error;
        }
        if (reset) this.records.clear();
        for (const row of rows) {
            this.records.delete(row.key);
            if (row.value) this.records.set(row.key, row);
        }
    }
}
const disk = new MemoryDisk();
const cache = new UserCacheStorage(disk, 3);
const example = { location: 'Japan', meta: { name: 'RAM only', createdAt: '2020-01-01', affiliateUsername: null } };
await cache.load();
for (const name of ['A', 'B', 'C']) cache.set(name, example);
assert.equal(await cache.save(), true);
assert.equal(disk.records.get('a').value.meta, undefined);
assert.ok(disk.records.get('a').value.c);
cache.set('A', { location: 'Germany' });
await cache.save();
assert.deepEqual(disk.batches.at(-1), { reset: false, keys: ['a'] });
await cache.save();
assert.equal(disk.batches.length, 2);
cache.get('B');
cache.set('D', example);
await cache.save();
assert.deepEqual([...disk.records.keys()], ['a', 'b', 'd'], 'Eviction and LRU promotion survive restart');

let release;
disk.wait = new Promise(resolve => { release = resolve; });
cache.set('a', { location: 'France' });
const first = cache.save();
await Promise.resolve();
cache.set('a', { location: 'Spain' });
const second = cache.save();
release();
assert.deepEqual(await Promise.all([first, second]), [true, true]);
assert.equal(disk.records.get('a').value.location, 'Spain');
assert.equal(cache.saveTimeoutId, null);
disk.wait = null;

disk.failure = new Error('Simulated transaction failure');
cache.delete('b');
assert.equal(await cache.save(), false);
assert.equal(cache.dirty, true);
assert.ok(cache.saveTimeoutId);
cache.set('a', example);
await cache.save();
assert.equal(disk.records.has('b'), false);
assert.equal(disk.records.get('a').value.location, 'Japan');

disk.wait = new Promise(resolve => { release = resolve; });
cache.set('e', example);
disk.failure = new Error('Aborted before clear');
const aborted = cache.save();
await Promise.resolve();
const clearing = cache.clear();
cache.set('new', example);
release();
assert.equal(await aborted, false);
assert.equal(await clearing, true);
assert.deepEqual([...disk.records.keys()], ['new'], 'An older failed write must never undo clear');
disk.wait = null;
disk.records.set('expired', { key: 'expired', expiry: Date.now() - 1, value: example });
const restarted = new UserCacheStorage(disk);
await restarted.load();
assert.equal(restarted.size, 1);
assert.equal(restarted.get('new').meta.partial, true);
await restarted.save();
assert.equal(disk.records.has('expired'), false);

const local = { [STORAGE_KEYS.CACHE]: { old: { value: example, expiry: Date.now() + 10000 } } };
const persistence = new AccountPersistence({
    get: async () => local, set: async patch => Object.assign(local, patch)
});
persistence.commit = async () => { throw new Error('Simulated migration failure'); };
await persistence.migrate([]);
assert.ok(local[STORAGE_KEYS.CACHE].old);
assert.equal(persistence.incremental, false);
persistence.commit = async () => {};
await persistence.migrate([]);
assert.equal(persistence.incremental, true);
const marker = local[STORAGE_KEYS.CACHE];
persistence.open = async () => { throw new Error('Database temporarily unavailable'); };
const offline = new UserCacheStorage(persistence, 2);
await offline.load();
for (let i = 0; i < 100; i++) offline.set('new' + i, example);
assert.equal(offline.size, 2);
assert.ok(offline.get('new99'));
assert.equal(offline.pending.size, 0, 'Memory-only mode must not accumulate keys after eviction');
assert.equal(offline.saveTimeoutId, null);
assert.equal(await offline.save(), false);
assert.equal(local[STORAGE_KEYS.CACHE], marker);
let transactions = 0;
persistence.commit = async () => { transactions++; throw new Error('Still offline'); };
local[STORAGE_KEYS.CACHE] = 'indexedDB:accounts:2';
assert.equal(await offline.clear(), false);
assert.equal(transactions, 0, 'Never clear an unknown format');
local[STORAGE_KEYS.CACHE] = marker;
assert.equal(await offline.clear(), false, 'An unsuccessful Clear must report failure');
assert.equal(offline.readFailed, true);
assert.equal(transactions, 1);
const batches = [];
let complete;
persistence.commit = async (rows, reset) => {
    batches.push([rows.map(row => row.key), reset]);
    if (reset) await new Promise(resolve => { complete = resolve; });
};
const recovering = offline.clear();
await new Promise(resolve => setImmediate(resolve));
offline.set('during', example);
complete();
assert.equal(await recovering, true);
assert.equal(offline.readFailed, false);
assert.equal(await offline.save(), true);
assert.deepEqual(batches, [[[], true], [['during'], false]], 'Preserve new observations after recovery');
assert.equal(local[STORAGE_KEYS.CACHE], marker);
console.log('PASS cache batching, concurrent saves, eviction, clear, restart, expiry and migration recovery');
