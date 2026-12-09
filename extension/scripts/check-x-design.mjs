/** X's two web designs: the popup's design read. */
import assert from 'node:assert/strict';
import { MESSAGE_TYPES } from '../src/shared/constants.js';
import { X_DESIGN, xDesignOf, readActiveTabDesign } from '../src/shared/x-design.js';

let passed = 0;
async function check(name, run) {
    await run();
    passed++;
    console.log(`PASS ${name}`);
}

const page = (attributes = {}) => ({ documentElement: { hasAttribute: name => Object.hasOwn(attributes, name) } });

await check('A page reports which X design it runs', () => {
    assert.equal(xDesignOf(page({ 'data-app-version': 'f62c27b4' })), X_DESIGN.NEW);
    assert.equal(xDesignOf(page()), X_DESIGN.CLASSIC);
});

function tabsApi(tabs, reply) {
    const sent = [];
    return {
        sent,
        tabs: {
            query: async () => tabs,
            sendMessage: async (id, message) => {
                sent.push([id, message]);
                return typeof reply === 'function' ? reply() : reply;
            }
        }
    };
}

await check('The popup asks only the active X tab and trusts only known answers', async () => {
    let api = tabsApi([{ id: 7, url: 'https://x.com/home' }], { success: true, design: 'new' });
    assert.equal(await readActiveTabDesign(api), X_DESIGN.NEW);
    assert.deepEqual(api.sent, [[7, { type: MESSAGE_TYPES.GET_X_DESIGN }]]);
    api = tabsApi([{ id: 7, url: 'https://twitter.com/i/chat' }], { success: true, design: 'classic' });
    assert.equal(await readActiveTabDesign(api), X_DESIGN.CLASSIC);
    api = tabsApi([{ id: 7, url: 'https://example.com/' }], { success: true, design: 'new' });
    assert.equal(await readActiveTabDesign(api), null);
    assert.equal(api.sent.length, 0, 'Other sites are never messaged');
    api = tabsApi([{ id: 7 }], { success: true, design: 'new' });
    assert.equal(await readActiveTabDesign(api), null, 'A tab whose address X-Posed cannot see is not X');
    assert.equal(api.sent.length, 0);
    api = tabsApi([{ id: '7', url: 'https://x.com/home' }], { success: true, design: 'new' });
    assert.equal(await readActiveTabDesign(api), null, 'A malformed tab id is not messaged');
    for (const reply of [undefined, {}, { success: false, design: 'new' }, { success: true, design: 'beta' },
        () => { throw new Error('Receiving end does not exist'); }]) {
        assert.equal(await readActiveTabDesign(tabsApi([{ id: 7, url: 'https://x.com/home' }], reply)), null);
    }
    assert.equal(await readActiveTabDesign({ tabs: { query: async () => { throw new Error('closed'); } } }), null);
});

console.log(`${passed} X design checks passed.`);
