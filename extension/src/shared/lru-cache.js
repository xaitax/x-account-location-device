/**
 * LRU (Least Recently Used) Cache Implementation
 * Shared across the extension for consistent caching behavior
 * @module lru-cache
 */

// Default max size - same as CACHE_CONFIG.MAX_ENTRIES but avoiding import
// to prevent potential circular dependencies
const DEFAULT_MAX_SIZE = 50000;

/**
 * LRU Cache with configurable max size and automatic eviction
 * @template K, V
 */
export class LRUCache {
    /**
     * @param {number} [maxSize=50000] - Maximum number of entries
     */
    constructor(maxSize = DEFAULT_MAX_SIZE) {
        this.maxSize = maxSize;
        /** @type {Map<K, V>} */
        this.cache = new Map();
    }

    /**
     * Get a value from the cache, updating its position to most recently used
     * @param {K} key - The key to look up
     * @returns {V|undefined} - The cached value or undefined if not found
     */
    get(key) {
        if (!this.cache.has(key)) {
            return undefined;
        }
        // Move to end (most recently used)
        const value = this.cache.get(key);
        this.cache.delete(key);
        this.cache.set(key, value);
        return value;
    }

    /** Inspect an entry without changing its eviction order. */
    peek(key) {
        return this.cache.get(key);
    }

    /**
     * Set a value in the cache, evicting oldest entry if at capacity
     * @param {K} key - The key to store
     * @param {V} value - The value to store
     * @returns {K|undefined} Evicted key, if any
     */
    set(key, value) {
        let evicted;
        if (!this.cache.delete(key) && this.cache.size >= this.maxSize) {
            evicted = this.cache.keys().next().value;
            this.cache.delete(evicted);
        }
        this.cache.set(key, value);
        return evicted;
    }

    /**
     * Check if a key exists in the cache
     * @param {K} key - The key to check
     * @returns {boolean}
     */
    has(key) {
        return this.cache.has(key);
    }

    /**
     * Delete a key from the cache
     * @param {K} key - The key to delete
     * @returns {boolean} - True if the key was deleted
     */
    delete(key) {
        return this.cache.delete(key);
    }

    /**
     * Clear all entries from the cache
     */
    clear() {
        this.cache.clear();
    }

    /**
     * Get the current number of entries
     * @returns {number}
     */
    get size() {
        return this.cache.size;
    }

    /**
     * Get an iterator of [key, value] pairs
     * @returns {IterableIterator<[K, V]>}
     */
    entries() {
        return this.cache.entries();
    }

    /**
     * Get an iterator of keys
     * @returns {IterableIterator<K>}
     */
    keys() {
        return this.cache.keys();
    }

    /**
     * Get an iterator of values
     * @returns {IterableIterator<V>}
     */
    values() {
        return this.cache.values();
    }
}

export default LRUCache;

/** The DOM preserves display casing, but one X handle owns one cache slot. */
export class HandleCache extends LRUCache {
    get(name) { return super.get(name?.toLowerCase()); }
    peek(name) { return super.peek(name?.toLowerCase()); }
    has(name) { return super.has(name?.toLowerCase()); }
    set(name, value) { return super.set(name.toLowerCase(), value); }
    delete(name) { return super.delete(name?.toLowerCase()); }
}
