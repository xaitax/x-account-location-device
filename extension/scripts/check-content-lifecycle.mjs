import assert from 'node:assert/strict';
import { createLifecycle, whenBodyReady } from '../src/shared/lifecycle.js';
import { createChatStyles } from '../src/content/chat-styles.js';

const page = new EventTarget();
page.readyState = 'loading';
const abandoned = createLifecycle();
let starts = 0;
whenBodyReady(abandoned, () => starts++, page);
abandoned.dispose();
const active = createLifecycle();
whenBodyReady(active, () => starts++, page);
page.body = {};
page.dispatchEvent(new Event('DOMContentLoaded'));
page.dispatchEvent(new Event('DOMContentLoaded'));
assert.equal(starts, 1, 'Only the active session starts once');
active.dispose();

page.readyState = 'complete';
const restored = createLifecycle();
whenBodyReady(restored, () => starts++, page);
assert.equal(starts, 2);
const order = [];
restored.add(() => order.push(1));
restored.add(() => order.push(2));
restored.dispose();
restored.dispose();
assert.deepEqual(order, [2, 1]);

page.body = null;
const waiting = createLifecycle();
const late = createLifecycle();
whenBodyReady(waiting, () => starts++, page);
whenBodyReady(late, () => starts++, page);
waiting.dispose();
page.body = {};
await new Promise(resolve => setTimeout(resolve, 130));
assert.equal(starts, 3, 'Pagehide cancels a pending body retry');
late.dispose();

let attempts = 0;
globalThis.fetch = async url => {
    assert.equal(url, 'styles/badges.css');
    return { ok: ++attempts > 1, text: async () => '.badge {}' };
};
globalThis.CSSStyleSheet = class {
    replaceSync(css) { this.css = css; }
};
const session = createLifecycle();
const prepare = createChatStyles(session, 'styles/badges.css');
const existing = {}, a = { adoptedStyleSheets: [existing] }, b = { adoptedStyleSheets: [] };
await assert.rejects(prepare(a), /unavailable/);
const [removeA, removeB] = await Promise.all([prepare(a), prepare(b)]);
assert.equal(attempts, 2);
assert.equal(a.adoptedStyleSheets[1], b.adoptedStyleSheets[0]);
assert.equal(b.adoptedStyleSheets[0].css, '.badge {}');
removeA();
assert.deepEqual(a.adoptedStyleSheets, [existing]);
removeB();
assert.deepEqual(b.adoptedStyleSheets, []);

const pending = prepare(b);
session.dispose();
assert.equal(await pending, undefined);
assert.deepEqual(b.adoptedStyleSheets, []);
console.log('PASS early/late startup, disposal, restore and shared chat stylesheet ownership');
