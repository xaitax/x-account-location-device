import { withRequestTimeout } from '../shared/request-policy.js';

/** One deadline includes response decoding. Opt-out cancels every kind of request. */
export function cloudRequest(url, timeoutMs, activity, entries) {
    return withRequestTimeout(async signal => {
        signal.throwIfAborted();
        const init = entries ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entries })
        } : { method: 'GET', headers: { Accept: 'application/json' } };
        const response = await fetch(url, { ...init, signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
    }, timeoutMs, undefined, activity);
}
