/**
 * X's new design keeps a row's stored height unless the row still measures above
 * zero, so a display: none row leaves its old space blank (issue #100). The hidden
 * row must keep a measurable box there. Classic rows are removed as before (#86).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles/content.css', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = css.split('}').map(rule => rule.split('{')).filter(parts => parts.length === 2)
    .map(([selector, body]) => ({ selector: selector.trim(), body }));
const marked = rules.filter(rule => rule.selector.includes('[data-x-cell-hidden="true"]'));

const row = marked.filter(rule => rule.selector.split(',').some(part => /\[data-xp-cell\]\[data-x-cell-hidden="true"\]$/.test(part.trim())));
assert.equal(row.length, 1, 'one rule collapses a hidden row in the new design');
assert.ok(!/display:\s*none/.test(row[0].body), 'a hidden new-design row is never display: none');
assert.match(row[0].body, /block-size:\s*1px\s*!important/, 'the hidden row keeps a 1px box that X can measure');
assert.match(row[0].body, /visibility:\s*hidden\s*!important/, 'the 1px row shows nothing and takes no focus');

// No rule may remove the new-design row itself, whatever form its selector takes.
for (const rule of marked.filter(rule => /display:\s*none/.test(rule.body))) {
    for (const part of rule.selector.split(',')) {
        const subject = part.trim().split(/[\s>+~]+/).pop();
        assert.ok(!subject.includes('data-xp-cell'), `display: none must not target the new-design row: ${part.trim()}`);
    }
}
assert.ok(marked.some(rule => rule.selector === '[data-testid="cellInnerDiv"][data-x-cell-hidden="true"]' &&
    /display:\s*none\s*!important/.test(rule.body)), 'classic rows are still removed');

console.log('hidden-row checks passed');
