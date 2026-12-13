/** Local account cache only. Settings, profiles and exports keep their existing formats. */
import browserAPI from './browser-api.js';
import { STORAGE_KEYS } from './constants.js';

const DATABASE = 'x-posed-accounts';
const STORE = 'accounts';
const POINTER = 'indexedDB:accounts:1';

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = globalThis.indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
            // A blocked open may still succeed after the retry has taken over.
            request.onsuccess = () => request.result.close();
            reject(new Error('Opening the account cache was blocked.'));
        };
        request.onsuccess = () => resolve(request.result);
    });
}

// A request can succeed before the browser commits the transaction. Acknowledge
// writes only on completion, and abort the whole batch on a synchronous put error.
function transaction(database, mode, run) {
    return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE, mode, { durability: 'strict' });
        let result;
        tx.oncomplete = () => resolve(result?.result);
        tx.onabort = () => reject(tx.error || new Error('Account cache transaction aborted.'));
        try {
            result = run(tx.objectStore(STORE));
        } catch (error) {
            tx.abort();
            reject(error);
        }
    });
}

// Group accounts into 1,024 small pages. At capacity a typical page has ~49
// entries. Imports avoid 50,000 separate IDB writes, ordinary edits touch one
// page, and the complete key inside the Map disambiguates hash collisions.
function pageFor(key) {
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    return hash & 1023;
}

function writePage(store, id, changes, page = new Map()) {
    for (const row of changes) {
        if (row.value === undefined) page.delete(row.key);
        else page.set(row.key, row);
    }
    if (page.size) store.put(page, id);
    else store.delete(id);
}

export class AccountPersistence {
    constructor(local = browserAPI.storage.local, open = openDatabase) {
        this.local = local;
        this.open = open;
        this.incremental = false;
        this.order = 0;
    }

    database() {
        return this.connection ??= this.open().then(db => {
            db.onclose = db.onversionchange = () => {
                db.onclose = db.onversionchange = null;
                this.connection = null;
                db.close();
            };
            return db;
        }).catch(error => {
            this.connection = null;
            throw error;
        });
    }

    async read() {
        const stored = (await this.local.get(STORAGE_KEYS.CACHE))[STORAGE_KEYS.CACHE];
        if (stored === POINTER) {
            // Never replace an unreadable database with an empty local snapshot.
            this.incremental = true;
            const pages = await transaction(await this.database(), 'readonly', store => store.getAll());
            const rows = [];
            for (const page of pages) {
                for (const row of page.values()) rows.push(row);
            }
            rows.sort((a, b) => a.order - b.order);
            this.order = rows.at(-1)?.order || 0;
            return rows;
        }
        if (stored !== null && stored !== undefined && (typeof stored !== 'object' || Array.isArray(stored))) {
            throw new Error('Unknown account cache format.');
        }
        this.needsMigration = !!globalThis.indexedDB;
        return Object.entries(stored || {}).map(([key, entry]) => ({ ...entry, key }));
    }

    async migrate(rows) {
        // The v4 object stays authoritative until both writes succeed. A crash
        // between them simply repeats this idempotent replacement next startup.
        try {
            await this.commit(rows, true);
            await this.local.set({ [STORAGE_KEYS.CACHE]: POINTER });
            this.incremental = true;
        } catch (error) {
            console.warn('Using the local account snapshot for this session.', error);
        }
        this.needsMigration = false;
    }

    async write(rows, reset) {
        if (this.incremental) return this.commit(rows, reset);
        const snapshot = Object.create(null);
        for (const { key, value, expiry } of rows) snapshot[key] = { value, expiry };
        await this.local.set({ [STORAGE_KEYS.CACHE]: snapshot });
    }

    /** Only an explicit Clear may reset a known database without reading its rows. */
    async clearUnreadable() {
        const stored = await this.local.get(STORAGE_KEYS.CACHE);
        if (stored[STORAGE_KEYS.CACHE] !== POINTER) return false;
        await this.commit([], true);
        this.incremental = true;
        return true;
    }

    async commit(rows, reset) {
        const edits = new Map();
        for (const row of rows) {
            const id = pageFor(row.key);
            if (!edits.has(id)) edits.set(id, []);
            edits.get(id).push({ ...row, order: ++this.order });
        }
        return transaction(await this.database(), 'readwrite', store => {
            if (reset) store.clear();
            for (const [id, changes] of edits) {
                if (reset) writePage(store, id, changes);
                else {
                    // Read and merge inside the same transaction as the write.
                    const request = store.get(id);
                    request.onsuccess = () => writePage(store, id, changes, request.result);
                }
            }
        });
    }
}
