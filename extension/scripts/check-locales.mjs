import assert from 'node:assert/strict';
import { catalog } from './locale-fixture.mjs';

const en = catalog('en');
const ja = catalog('ja');
const slots = text => (text.match(/\$\d/g) || []).sort();
assert.deepEqual(Object.keys(en).sort(), Object.keys(ja).sort());
for (const [key, entry] of Object.entries(en)) {
    assert.ok(ja[key].message.trim(), key);
    assert.deepEqual(slots(entry.message), slots(ja[key].message), key);
}
console.log(Object.keys(en).length + ' English and Japanese messages checked.');
