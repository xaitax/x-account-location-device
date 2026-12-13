import { missDeadline } from '../shared/lookup-misses.js';
import { HandleCache } from '../shared/lru-cache.js';

/** Intersections can arrive after unobserve(), including after a session restart. */
export class VisibilityQueue {
    constructor(limit = 500) {
        this.limit = limit;
        this.pending = new Set();
    }

    start(process) {
        if (this.observer) return;
        const observer = new IntersectionObserver(entries => {
            if (this.observer !== observer) return;
            for (const { target, isIntersecting } of entries) {
                if (!isIntersecting || !this.pending.delete(target)) continue;
                observer.unobserve(target);
                if (target.isConnected) process(target);
            }
        }, { rootMargin: '200px', threshold: 0 });
        this.observer = observer;
    }

    add(element, process) {
        if (!this.observer) return process(element);
        if (element.dataset.xProcessed || this.pending.has(element)) return;
        if (this.pending.size >= this.limit) this.remove(this.pending.values().next().value);
        this.pending.add(element);
        this.observer.observe(element);
    }

    remove(element) {
        if (this.pending.delete(element)) this.observer?.unobserve(element);
    }

    stop() {
        this.observer?.disconnect();
        this.observer = null;
        this.pending.clear();
    }
}

/** Each handle has a single owner. Waiters receive the same retry deadline. */
export class LookupQueue {
    constructor(limit = 200, timeout = 30000) {
        this.limit = limit;
        this.timeout = timeout;
        this.entries = new Map();
        // Keep only a bounded identity token after timeout, never a row or callback.
        this.expired = new HandleCache(limit);
        this.generation = 0;
    }

    acquire(screenName) {
        const handle = screenName.toLowerCase();
        const existing = this.entries.get(handle);
        if (existing) return { wait: existing.wait };
        this.expired.delete(handle);
        if (this.entries.size >= this.limit) this.entries.values().next().value.cancel();

        let complete;
        const wait = new Promise(resolve => { complete = resolve; });
        const finish = result => {
            if (this.entries.get(handle) !== owner) {
                if (this.expired.peek(handle) === wait) this.expired.delete(handle);
                return;
            }
            clearTimeout(timer);
            this.entries.delete(handle);
            owner.cleanup?.();
            complete(result);
        };
        const cancel = () => {
            owner.cancelled = true;
            finish({ cancelled: true });
        };
        const owner = { wait, finish, cancel, cancelled: false };
        const timer = setTimeout(() => {
            this.expired.set(handle, wait);
            cancel();
        }, this.timeout);
        this.entries.set(handle, owner);
        return owner;
    }

    canRecover(name, owner) {
        return owner.cancelled && this.expired.peek(name) === owner.wait;
    }

    clear() {
        this.generation++;
        this.expired.clear();
        for (const owner of this.entries.values()) owner.cancel();
    }
}

/** The isolated world observes SPA changes through mutations and back/forward. */
export function watchNavigation(onNavigate) {
    let path = location.pathname;
    let timers = [];
    const cancel = () => timers.forEach(id => clearTimeout(id));
    const check = () => {
        if (location.pathname === path) return;
        path = location.pathname;
        cancel();
        onNavigate();
        timers = [150, 600, 1500].map(delay => setTimeout(onNavigate, delay));
    };
    window.addEventListener('popstate', check);
    return {
        check,
        stop() {
            window.removeEventListener('popstate', check);
            cancel();
        }
    };
}

/** A later scan can retry when the original deadline passes. */
export function lookupRetryAt(response, now = Date.now()) {
    const miss = missDeadline(response, now);
    if (miss !== null) return miss;
    if (response?.code === 'RATE_LIMITED') {
        const reset = typeof response.retryAfter === 'number' ? response.retryAfter : Date.parse(response.retryAfter);
        if (Number.isFinite(reset) && reset > now) return reset;
    } else if (!['NETWORK_ERROR', 'TIMEOUT'].includes(response?.code)) {
        return null;
    }
    return now + 60000;
}
