/** Reply membership is derived only from explicit links observed in this tab. */
import assert from 'node:assert/strict';
import { collectPostRelations } from '../src/shared/post-relations.js';
import { isFilteringPage, isInPostScope } from '../src/content/related-posts.js';
import { XP_ROLE } from '../src/shared/x-layout.js';
import { profileSettings } from '../src/shared/profiles.js';
import { prepareBackupImport } from '../src/shared/backup.js';
import {
    configurePostRelations, clearPostRelations, needsPostRelations, isThreadReply,
    mergePostRelationsBatch, rememberPostRelation
} from '../src/content/post-relations-cache.js';

const replies = { repliesOnly: true };
assert.equal(profileSettings().repliesOnly, false);
assert.equal(profileSettings(replies).repliesOnly, true);
assert.throws(() => prepareBackupImport({ settings: { repliesOnly: 1 } }));
for (const enabled of [false, true]) {
    for (const related of [false, true]) {
        assert.equal(needsPostRelations({ repliesOnly: enabled, hideRelatedPosts: related }), enabled || related);
    }
}

const { generation } = configurePostRelations(true, 'id:7');
const batch = posts => mergePostRelationsBatch({ generation, posts });
const observed = collectPostRelations([
    { __typename: 'Tweet', rest_id: '20', legacy: { in_reply_to_status_id_str: '10' } },
    { __typename: 'Tweet', rest_id: '30', reply_to_results: { rest_id: '20' } },
    { __typename: 'Tweet', rest_id: '40', quoted_tweet_results: { rest_id: '10' } },
    { __typename: 'Tweet', rest_id: '50', legacy: { conversation_id_str: '10' } }
]);
batch(observed);
assert.equal(isThreadReply('20', '10'), true, 'direct reply without a stored parent');
assert.equal(isThreadReply('30', '10'), true, 'nested reply across both response shapes');
for (const id of ['10', '40', '50', '60', null]) assert.equal(isThreadReply(id, '10'), false);
assert.equal(isThreadReply('30', '20'), true);
assert.equal(isThreadReply('20', '30'), false, 'ancestors remain visible');
batch([{ id: '60', replyToId: '70' }]);
assert.equal(isThreadReply('60', '10'), false);
batch([{ id: '70', replyToId: '10' }]);
assert.equal(isThreadReply('60', '10'), true, 'late parent invalidates a negative result');
rememberPostRelation({ id: '70', author: 'name' });
assert.equal(isThreadReply('60', '10'), true, 'sparse DOM observation retains the edge');
batch([{ id: '70', replyToId: '60' }]);
assert.equal(isThreadReply('60', '10'), false, 'cycle and replacement');

let id = '30';
const row = { matches: () => true, hasAttribute: name => name === XP_ROLE.POST,
    parentElement: { matches: () => true, getAttribute: () => '/author/status/' + id } };
globalThis.location = { pathname: '/home' };
assert.equal(isFilteringPage({}), true);
assert.equal(isFilteringPage(replies), false);
assert.equal(isInPostScope(null, {}), true);
assert.equal(isInPostScope(null, replies), false);
for (const path of ['/home', '/i/lists/1', '/search', '/profile', '/other/status/45']) {
    location.pathname = path;
    assert.equal(isInPostScope(row, replies), false);
}
location.pathname = '/author/status/10';
assert.equal(isFilteringPage(replies), true);
assert.equal(isInPostScope(row, replies), true);
id = '10';
assert.equal(isInPostScope(row, replies), false, 'reused focal row');
id = '30';
configurePostRelations(true, 'id:8');
assert.equal(batch(observed).size, 0, 'stale viewer batch');
assert.equal(isInPostScope(row, replies), false, 'viewer change discards ancestry');
clearPostRelations();
delete globalThis.location;
console.log('PASS reply scope, thread navigation, incomplete chains, cycles and viewer isolation');
