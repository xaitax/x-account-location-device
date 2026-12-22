/**
 * X's rebuilt app writes the first results of a directly opened post, search or profile
 * into the page as inline scripts, instead of requesting them (recorded 2026-12-21). The
 * reader takes X's JSON out of those scripts without running them, and the MAIN-world
 * page script hands it to the same readers as X's own responses. No network or browser.
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { EMBEDDED_LIMITS, decodeStringLiteral, readEmbeddedPayloads } from '../src/shared/embedded-data.js';

// --- Fixtures shaped like a direct conversation load (field names recorded, values synthetic) ---
const user = (id, handle, following = false) => ({
    __typename: 'User', rest_id: id, core: { screen_name: handle, name: handle },
    profile_bio: { description: `Bio of ${handle} </script>` }, relationship_perspectives: { following }
});
const tweet = (id, handle, authorId, extra = {}) => ({
    __typename: 'Tweet', rest_id: id, core: { user_results: { result: user(authorId, handle, handle === 'friend') } },
    legacy: { lang: 'en', full_text: 'Text with "quotes", a \\ backslash and\na new line' }, ...extra
});
const detail = { data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineAddEntries', entries: [
    { content: { itemContent: { tweet_results: { result: tweet('100', 'opener', '11') } } } },
    { content: { items: [{ item: { itemContent: { tweet_results: { result: tweet('101', 'friend', '12', {
        reply_to_results: { rest_id: '100' }, reply_to_user_results: { result: { core: { screen_name: 'opener' } } }
    }) } } } }] } }
] }] } } };
const viewer = { data: { viewer: { user_results: { result: user('11', 'opener') } } } };
// X's serializer writes each response as a JavaScript string literal; "<" may be escaped.
const literal = value => JSON.stringify(JSON.stringify(value)).replace(/</g, '\\x3C');
const routerScript = '$_TSR.router=($R=>$R[0]={manifest:void 0,matches:$R[1]=[$R[2]={i:"__root__",ssr:!0}],' +
    `dehydratedData:{queryStream:$R[3]=[$R[4]={kind:0,requestId:2,key:"[\\"viewer\\"]",name:"Viewer"},` +
    `$R[5]={kind:1,requestId:2,key:"[\\"viewer\\"]",result:$R[6]={kind:0,value:${literal(viewer)}}}]}})($R["tsr"])`;
const streamScript = `($R=>$R[49].next($R[50]={kind:1,requestId:3,key:"[\\"TweetDetail\\",{\\"focalTweetId\\":\\"100\\"}]",` +
    `result:$R[51]={kind:0,value:${literal(detail)}}}))($R["tsr"]);document.currentScript.remove()`;

// --- String literals ---
{
    assert.equal(decodeStringLiteral('plain'), 'plain');
    assert.equal(decodeStringLiteral('a\\"b\\\\c\\/d'), 'a"b\\c/d');
    assert.equal(decodeStringLiteral('\\x3C/script>'), '</script>');
    assert.equal(decodeStringLiteral('\\u003C\\u{1F600}'), '<\u{1F600}');
    assert.equal(decodeStringLiteral('\\n\\r\\t\\b\\f\\v\\0'), '\n\r\t\b\f\v\0');
    assert.equal(decodeStringLiteral("it\\'s"), "it's");
    assert.equal(decodeStringLiteral('line\\\ncontinued'), 'linecontinued');
    for (const malformed of ['\\x4', '\\u12', '\\u{110000}', '\\u{}', 'trailing\\', '\\01']) {
        assert.equal(decodeStringLiteral(malformed), null, `malformed escape ${malformed}`);
    }
}

// --- Reading a script ---
{
    assert.deepEqual(readEmbeddedPayloads(streamScript), [detail], 'a streamed response');
    assert.deepEqual(readEmbeddedPayloads(routerScript), [viewer], 'a response in the router state; keys are not responses');
    // Other strings, comments and literals that only look like JSON are skipped.
    const noise = `/* "{\\"__typename\\":\\"Tweet\\"}" */ x='{"__typename":"Tweet","rest_id":"1"}';` +
        'y=`{"__typename":"User"}`;z="{\\"broken\\": \\"this object never closes, so it is not JSON\\"";w="short";' +
        streamScript;
    assert.deepEqual(readEmbeddedPayloads(noise), [detail]);
    // An unterminated literal ends the scan; what came before it is kept.
    assert.deepEqual(readEmbeddedPayloads(`a=${literal(viewer)};b="{\\"__typename\\":\\"Tweet\\"`), [viewer]);
    // Only scripts that can carry X's typed objects are read, and never oversized ones.
    assert.deepEqual(readEmbeddedPayloads(`a=${literal({ data: { plain: true } })}`), []);
    assert.deepEqual(readEmbeddedPayloads(`a=${literal(viewer)}`.padEnd(EMBEDDED_LIMITS.MAX_SCRIPT_LENGTH + 1)), []);
    assert.deepEqual(readEmbeddedPayloads(null), []);
}

// --- The page script reads the page as it loads (MAIN world, document_start) ---
const bundle = await rollup({ input: fileURLToPath(new URL('../src/content/page-script.js', import.meta.url)) });
const { output } = await bundle.generate({ format: 'iife' });
await bundle.close();
const production = output[0].code;

class Target {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, callback, options = {}) {
        const entries = this.listeners.get(type) || [];
        entries.push({ callback, once: options?.once === true });
        this.listeners.set(type, entries);
    }
    dispatchEvent(event) {
        for (const entry of [...(this.listeners.get(event.type) || [])]) {
            if (entry.once) this.listeners.set(event.type, this.listeners.get(event.type).filter(item => item !== entry));
            entry.callback.call(this, event);
        }
    }
}

function harness({ path = '/opener/status/100', cookie = 'twid=u%3D11' } = {}) {
    const window = new Target();
    const document = new Target();
    Object.assign(document, { cookie, readyState: 'loading', querySelector: () => null });
    const observers = [];
    class MutationObserver {
        constructor(callback) { this.callback = callback; this.queue = []; observers.push(this); }
        observe(target, options) { this.target = target; this.options = options; this.active = true; }
        disconnect() { this.active = false; this.queue = []; }
        takeRecords() { const records = this.queue; this.queue = []; return records; }
    }
    const record = (added, removed) => {
        for (const observer of observers) if (observer.active) observer.queue.push({ addedNodes: added, removedNodes: removed });
    };
    // Mutation observers report in a microtask, here when the test says so.
    const deliver = () => {
        for (const observer of observers) {
            if (observer.active && observer.queue.length) observer.callback(observer.takeRecords(), observer);
        }
    };
    class CustomEvent {
        constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    }
    class Response { async json() { return null; } }
    class XHR extends Target { open() {} setRequestHeader() {} send() {} }
    const events = [];
    for (const type of ['x-posed-post-relations', 'x-posed-profiles', 'x-posed-following']) {
        window.addEventListener(type, event => events.push({ type, detail: JSON.parse(event.detail) }));
    }
    vm.runInNewContext(production, { window, document, location: new URL(`https://x.com${path}`), MutationObserver,
        Response, XMLHttpRequest: XHR, CustomEvent, Headers, URL, console, performance, setTimeout, clearTimeout,
        AbortController, fetch: async () => new Response() });
    const script = (text, { src = '' } = {}) => ({ nodeName: 'SCRIPT', src, textContent: text });
    const parse = (...nodes) => { record(nodes, []); deliver(); };
    const run = (...nodes) => { record([], nodes); deliver(); };
    const loaded = () => { document.readyState = 'interactive'; document.dispatchEvent({ type: 'DOMContentLoaded' }); };
    const setting = (type, detail) => window.dispatchEvent(new CustomEvent(`x-posed-set-${type}`, { detail: JSON.stringify(detail) }));
    const of = type => events.filter(event => event.type === type).map(event => event.detail);
    return { window, document, observers, script, parse, run, loaded, setting, of, events };
}

const relationsOf = batches => batches.flatMap(batch => batch.posts);
const opener = { id: '100', author: 'opener', authorId: '11', language: 'en' };
const reply = { id: '101', author: 'friend', authorId: '12', language: 'en', replyToId: '100', replyToAuthor: 'opener' };

let groups = 0;
function check(name, run) { run(); groups++; console.log(`PASS ${name}`); }

check('Embedded posts are kept until the content script turns reply links on', () => {
    const h = harness();
    assert.equal(h.observers.length, 1);
    assert.equal(h.observers[0].target, h.document);
    assert.deepEqual({ ...h.observers[0].options }, { childList: true, subtree: true });
    const router = h.script(routerScript);
    const stream = h.script(streamScript);
    h.parse(router, stream);
    h.run(router, stream);
    assert.equal(h.events.length, 0, 'nothing leaves the page before the preferences arrive');
    h.setting('post-relations', { enabled: true, generation: 4 });
    const batches = h.of('x-posed-post-relations');
    assert.equal(batches.length, 1);
    assert.equal(batches[0].generation, 4);
    assert.deepEqual(relationsOf(batches).sort((a, b) => a.id.localeCompare(b.id)), [opener, reply]);
    // The same generation again is no new request; a new one starts over.
    h.setting('post-relations', { enabled: true, generation: 4 });
    assert.equal(h.of('x-posed-post-relations').length, 1);
    h.setting('post-relations', { enabled: false });
    h.setting('post-relations', { enabled: true, generation: 5 });
    assert.equal(h.of('x-posed-post-relations').length, 2);
    assert.equal(h.of('x-posed-post-relations')[1].generation, 5);
    assert.equal(h.of('x-posed-profiles').length + h.of('x-posed-following').length, 0, 'only what is turned on');
});

check('Posts that arrive after the preferences are relayed right away', () => {
    const h = harness();
    h.setting('post-relations', { enabled: true, generation: 1 });
    const stream = h.script(streamScript);
    h.parse(stream);
    assert.equal(h.events.length, 0, 'a script is read once it has run');
    h.run(stream);
    assert.deepEqual(relationsOf(h.of('x-posed-post-relations')).map(post => post.id).sort(), ['100', '101']);
});

check('Profile details and follows use the same embedded responses', () => {
    const h = harness();
    const stream = h.script(streamScript);
    h.parse(stream);
    h.run(stream);
    h.setting('enrichment', { enabled: true });
    const profiles = h.of('x-posed-profiles').flatMap(batch => batch.users);
    assert.deepEqual(profiles.map(profile => [profile.u, profile.i, profile.b]).sort(),
        [['friend', '12', 'Bio of friend </script>'], ['opener', '11', 'Bio of opener </script>']]);
    h.setting('enrichment', { enabled: true });
    assert.equal(h.of('x-posed-profiles').length, 1, 'a repeated preference reads nothing again');

    h.setting('following', { enabled: true, viewer: 'id:11', generation: 2 });
    const follows = h.of('x-posed-following');
    assert.equal(follows.length, 1);
    assert.equal(follows[0].viewer, 'id:11');
    assert.equal(follows[0].generation, 2);
    assert.equal(follows[0].sequence, 0, 'the page itself is older than any request it makes');
    assert.deepEqual(follows[0].users.sort((a, b) => a.u.localeCompare(b.u)),
        [{ u: 'friend', following: true }, { u: 'opener', following: false }]);
});

check('Follows from a page served to another account are never relayed', () => {
    const h = harness({ cookie: 'twid=u%3D99' });
    const stream = h.script(streamScript);
    h.parse(stream);
    h.run(stream);
    h.document.cookie = 'twid=u%3D11';
    h.setting('following', { enabled: true, viewer: 'id:11', generation: 1 });
    assert.equal(h.of('x-posed-following').length, 0);
});

check('A script still loading is read once the page is parsed, then reading stops', () => {
    const h = harness();
    h.setting('post-relations', { enabled: true, generation: 1 });
    const stream = h.script(streamScript.slice(0, 200));
    const external = h.script(streamScript, { src: 'https://abs.twimg.com/x.js' });
    h.parse(stream, external);
    stream.textContent = streamScript;
    h.loaded();
    assert.equal(h.observers[0].active, false, 'the observer stops with the parser');
    assert.deepEqual(relationsOf(h.of('x-posed-post-relations')).map(post => post.id).sort(), ['100', '101'],
        'read whole, exactly once, and never from a script file');
    const late = h.script(streamScript);
    h.parse(late);
    h.run(late);
    assert.equal(h.of('x-posed-post-relations').length, 1);
});

check('Chat pages are never read', () => {
    for (const path of ['/i/chat/11-12', '/messages']) {
        const h = harness({ path });
        h.setting('post-relations', { enabled: true, generation: 1 });
        h.setting('enrichment', { enabled: true });
        assert.equal(h.observers.length, 0);
        assert.equal(h.events.length, 0);
    }
});

check('Held responses are bounded', () => {
    const h = harness();
    const scripts = Array.from({ length: EMBEDDED_LIMITS.MAX_PAYLOADS + 5 }, () => h.script(streamScript));
    h.parse(...scripts);
    h.run(...scripts);
    h.setting('post-relations', { enabled: true, generation: 1 });
    assert.equal(h.of('x-posed-post-relations').length, EMBEDDED_LIMITS.MAX_PAYLOADS);
});

console.log(`embedded-data checks passed (${groups} page-script groups)`);
