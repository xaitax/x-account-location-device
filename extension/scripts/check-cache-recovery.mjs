import assert from 'node:assert/strict';
import { AccountPersistence } from '../src/shared/account-persistence.js';
import { STORAGE_KEYS } from '../src/shared/constants.js';
import { UserCacheStorage } from '../src/shared/user-cache.js';

const quota = Object.assign(new Error('Storage full'), { name: 'QuotaExceededError' });
for (const incremental of [true, false]) {
    let attempts = 0, successful = false;
    const store = new UserCacheStorage({
        incremental, read: async () => [],
        async write() {
            attempts++;
            if (!successful) throw quota;
        }
    });
    await store.load();
    for (let i = 0; i < 8; i++) store.set('acct' + i, { device: 'Web' });
    assert.equal(await store.save(), false);
    assert.equal(attempts, 2, 'Bound pressure recovery to a single retry');
    assert.equal(store.size, 8, 'A failed retry must not discard any records');
    successful = true;
    assert.equal(await store.save(), true);
    assert.equal(store.size, 8);
    assert.equal(store.saveTimeoutId, null);
}

const unknown = new AccountPersistence({ get: async () => ({ [STORAGE_KEYS.CACHE]: 'indexedDB:accounts:2' }) });
await assert.rejects(unknown.read(), /Unknown account cache format/);
let opens = 0;
const persistence = new AccountPersistence({}, async () => {
    if (++opens === 1) throw new Error('Opening failed');
    return { close() {} };
});
await assert.rejects(persistence.database());
const [db, same] = await Promise.all([persistence.database(), persistence.database()]);
assert.equal(db, same);
assert.equal(opens, 2);
db.onversionchange();
assert.notEqual(await persistence.database(), db);

let snapshot;
let writes = 0;
const small = new UserCacheStorage({
    incremental: false,
    async write(rows) {
        if (!writes++) throw quota;
        snapshot = rows;
    }
});
for (const name of ['a', 'b', 'c', 'd']) small.set(name, { location: 'France' });
small.get('a');
assert.equal(await small.save(), true);
assert.deepEqual(snapshot.map(row => row.key), ['c', 'd', 'a']);
assert.equal(small.size, 3);

let reads = 0;
const cache = new UserCacheStorage({
    incremental: true,
    async read() {
        if (++reads === 1) throw new Error('Temporary database failure');
        return [{ key: 'old', expiry: Date.now() + 60000, value: { device: 'Web' } }];
    }
});
await Promise.all([cache.load(), cache.load(), cache.load()]);
assert.equal(reads, 2);
assert.equal(cache.get('old').device, 'Web');
assert.ok(!cache.readFailed);

let attempts = 0, unblock;
const disk = new Map();
const store = new UserCacheStorage({
    incremental: true,
    async write(rows) {
        if (++attempts === 1) throw quota;
        if (attempts === 2) await new Promise(resolve => { unblock = resolve; });
        for (const row of rows) {
            if (row.value) disk.set(row.key, row.value);
            else disk.delete(row.key);
        }
    }
});
for (let i = 0; i < 8; i++) store.set('acct' + i, { device: 'Web' });
const write = store.save();
await new Promise(resolve => setImmediate(resolve));
store.set('acct0', { device: 'Android' });
unblock();
assert.equal(await write, true);
assert.equal(store.size, 7);
assert.equal(store.get('acct0').device, 'Android');
assert.equal(store.get('acct1'), undefined);
await store.save();
assert.equal(disk.size, 7);
assert.equal(disk.get('acct0').device, 'Android');
console.log('PASS concurrent startup, bounded quota retry and in-flight changes');
