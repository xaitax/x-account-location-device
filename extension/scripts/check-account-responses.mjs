/** The MAIN-world projection and the worker must agree about usable account observations. */
import assert from 'node:assert/strict';
import { parseAccountResponse, AccountResponseMismatchError } from '../src/shared/account-response.js';
import { apiClient, API_ERROR_CODES } from '../src/background/api-client.js';
import { UserCacheStorage } from '../src/shared/user-cache.js';

const response = result => ({ data: { user_result_by_screen_name: { result } } });
const errors = [{ message: 'Temporarily unavailable' }];
for (const invalid of [null, [], {}, { errors }, { data: null, errors }, response(null), response({}),
    response({ about_profile: {} }),
    response({ core: { screen_name: 'example' }, about_profile: { source: '  ' } }),
    response({ about_profile: { account_based_in: {} } })]) {
    for (const fullMetadata of [true, false]) {
        assert.throws(() => parseAccountResponse(invalid, 'example', { fullMetadata }), { code: 'PARSE_ERROR' });
    }
    assert.throws(() => apiClient.parseResponse(invalid, 'example'), { code: API_ERROR_CODES.PARSE_ERROR });
}
const unavailable = response({ __typename: 'UserUnavailable' });
for (const fullMetadata of [true, false]) {
    assert.throws(() => parseAccountResponse(unavailable, 'example', { fullMetadata }), { code: 'NOT_FOUND' });
}
assert.throws(() => apiClient.parseResponse(unavailable, 'example'), { code: API_ERROR_CODES.NOT_FOUND });
const valid = response({ about_profile: { source: 'Web' } });
assert.equal(parseAccountResponse({ ...valid, errors }).device, 'Web');
assert.equal(parseAccountResponse(response({ about_profile: { account_based_in: 'Germany' } })).location, 'Germany');
const noDevice = parseAccountResponse(response({ about_profile: { account_based_in: 'Japan', source: ' ' } }));
assert.equal(noDevice.location, 'Japan');
assert.equal(noDevice.device, null);
assert.equal(parseAccountResponse(response({ about_profile: { source: 'Web', account_based_in: '' } })).device, 'Web');
const metadataOnly = response({ rest_id: '42', core: { screen_name: 'example', name: 'Example' } });
assert.equal(parseAccountResponse(metadataOnly, 'Example').meta.name, 'Example');
assert.throws(() => parseAccountResponse(metadataOnly, 'other'), AccountResponseMismatchError);
assert.throws(() => parseAccountResponse({ ...metadataOnly, errors }), { code: 'PARSE_ERROR' });
const store = new UserCacheStorage();
assert.equal(store.set('example', { location: null, device: null, meta: { affiliateUsername: null } }), false);
assert.equal(store.set('example', parseAccountResponse(metadataOnly)), true);
assert.equal(store.get('example').meta.restId, '42');
clearTimeout(store.saveTimeoutId);
const expiry = Date.now() + 50000;
const restore = value => UserCacheStorage.restore({ expiry, value }, Date.now());
assert.equal(restore({ location: null, device: null, af: '' }), null);
assert.ok(restore({ location: null, device: null, af: 'Publisher' }));
assert.ok(restore({ location: null, device: null, c: 1700000000 }));
assert.ok(restore({ location: 'Germany' }));
// Exercise the actual direct-client retry loop without contacting X.
apiClient.getHeaders = () => ({});
for (const [body, code] of [[JSON.stringify(unavailable), 'NOT_FOUND'], ['{}', 'PARSE_ERROR'], ['{', 'PARSE_ERROR']]) {
    let requests = 0;
    globalThis.fetch = async () => { requests++; return new Response(body); };
    await assert.rejects(apiClient.executeRequest('example'), { code });
    assert.equal(requests, 1, 'No immediate retries for an unusable answer');
}
console.log('PASS invalid replies, partial results, metadata-only accounts and old empty cache entries');
