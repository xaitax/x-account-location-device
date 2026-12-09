/** Native-row visibility regression checks. No browser, dependencies or traffic. */
import assert from 'node:assert/strict';
import { createTweetCellVisibility, isPostContextAttribute } from '../src/content/tweet-cell-visibility.js';

// A structural DOM double: selectors and tree ownership are exercised by the
// production controller; browser QA separately verifies real layout and CSS.
class Element {
    nodeType = 1;
    parentElement = null;
    children = [];
    attributes = new Map();
    writes = 0;

    constructor(tag, attributes = {}) {
        this.tagName = tag.toUpperCase();
        for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, value);
        this.dataset = new Proxy({}, {
            get: (_, key) => this.getAttribute(`data-${key.replace(/[A-Z]/g, value => `-${value.toLowerCase()}`)}`),
            set: (_, key, value) => {
                this.setAttribute(`data-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`, value);
                return true;
            },
            deleteProperty: (_, key) => {
                this.removeAttribute(`data-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`);
                return true;
            }
        });
    }

    get firstElementChild() { return this.children.find(child => child.nodeType === 1) || null; }
    get isConnected() { return this.tagName === 'BODY' || !!this.parentElement?.isConnected; }
    hasAttribute(name) { return this.attributes.has(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); this.writes++; }
    removeAttribute(name) { this.attributes.delete(name); this.writes++; }
    append(...nodes) {
        for (const node of nodes) {
            node.remove();
            node.parentElement = this;
            this.children.push(node);
        }
        return nodes[0];
    }
    remove() {
        if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
        this.parentElement = null;
    }
    matches(selector) {
        return selector.split(',').some(part => {
            const simple = part.trim();
            const tag = /^[a-z]+/i.exec(simple)?.[0];
            if (tag && tag.toUpperCase() !== this.tagName) return false;
            for (const [, name] of simple.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
                if (!(this.getAttribute('class') || '').split(/\s+/).includes(name)) return false;
            }
            for (const [, name, value] of simple.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
                if (!this.hasAttribute(name) || (value !== undefined && this.getAttribute(name) !== value)) return false;
            }
            return true;
        });
    }
    closest(selector) {
        for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
        return null;
    }
    querySelectorAll(selector) {
        const result = [];
        for (const child of this.children) {
            if (child.nodeType !== 1) continue;
            if (child.matches(selector)) result.push(child);
            result.push(...child.querySelectorAll(selector));
        }
        return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const node = (tag, attributes, ...children) => {
    const result = new Element(tag, attributes);
    result.append(...children);
    return result;
};
const hidden = cell => cell.getAttribute('data-x-cell-hidden') === 'true';
const mutation = (target, type = 'childList', values = {}) => ({
    target, type, addedNodes: [], removedNodes: [], ...values
});
const attribute = (target, name) => mutation(target, 'attributes', { attributeName: name });

function fixture() {
    const body = node('body');
    const author = node('div', { 'data-testid': 'User-Name' }, node('a', { href: '/author' }));
    const text = node('div', { 'data-testid': 'tweetText', lang: 'en' });
    const time = node('time', { datetime: '2026-11-11T10:00:00Z' });
    const permalink = node('a', { href: '/author/status/123' }, time);
    const article = node('article', { 'data-testid': 'tweet' }, author, text, permalink);
    const cell = node('div', { 'data-testid': 'cellInnerDiv' }, article);
    body.append(cell);
    return { body, cell, article, author, text, time, permalink, controller: createTweetCellVisibility() };
}

{
    const f = fixture();
    assert.ok(!hidden(f.cell));
    for (const [target, name] of [[f.text, 'lang'], [f.time, 'datetime'], [f.permalink, 'href'],
        [f.author.children[0], 'href'], [f.author, 'data-testid'], [f.cell, 'data-testid']]) {
        assert.ok(isPostContextAttribute(target, name), `${name} rechecks an already visible post`);
    }
    f.text.setAttribute('lang', 'de');
    assert.ok(isPostContextAttribute(f.text, 'lang'), 'Hidden-to-visible language changes request a verdict pass');
    f.text.setAttribute('lang', 'en');
    assert.ok(isPostContextAttribute(f.text, 'lang'), 'Visible-to-hidden language changes also request a verdict pass');
    for (const [target, name] of [[f.author, 'lang'], [f.article, 'class'], [f.cell, 'data-x-cell-hidden']]) {
        assert.equal(isPostContextAttribute(target, name), false, `${name} outside the native fact owner is ignored`);
    }
    const badge = f.author.append(node('span', { class: 'x-info-badge' }, node('a', { href: '/unrelated' })));
    assert.equal(isPostContextAttribute(badge.children[0], 'href'), false, 'Owned badge changes cannot request a verdict loop');
}

{
    const f = fixture();
    f.author.dataset.xBlock = 'hide';
    f.controller.sync(f.article);
    assert.ok(hidden(f.cell), 'A fully filtered post removes its native frame');
    const writes = f.cell.writes;
    f.controller.sync(f.article);
    assert.equal(f.cell.writes, writes, 'An unchanged verdict does not churn DOM attributes');
    f.article.setAttribute('class', 'native-rerender');
    f.controller.sync(f.article);
    assert.ok(hidden(f.cell), 'Native class replacement cannot discard the row verdict');
    f.author.dataset.xBlock = 'highlight';
    f.controller.sync(f.article);
    assert.ok(!hidden(f.cell), 'Highlight keeps the post and native frame visible');
    f.author.dataset.xBlock = '';
    f.article.dataset.xLangBlock = 'hide';
    f.controller.sync(f.article);
    assert.ok(hidden(f.cell), 'Whole-post language filtering also removes its frame');
    f.article.dataset.xLangBlock = 'highlight';
    f.controller.sync(f.article);
    assert.ok(!hidden(f.cell), 'Language Highlight is preserved');
    f.article.dataset.xLangBlock = 'hide';
    for (const state of ['hide', 'shown']) {
        f.article.dataset.xRelatedBlock = state;
        f.controller.sync(f.article);
        assert.ok(!hidden(f.cell), `Related-post ${state} keeps its Show post control or explicit reveal`);
    }
    delete f.article.dataset.xRelatedBlock;
    f.controller.sync(f.article);
    assert.ok(hidden(f.cell));
    f.controller.reset();
    assert.ok(!hidden(f.cell), 'Disable, settings/profile reset and teardown restore native frames');
}

{
    const f = fixture();
    const quoteAuthor = node('div', { 'data-testid': 'User-Name', 'data-x-block': 'hide', 'data-x-quote-block': 'hide' });
    const quote = node('div', { 'data-testid': 'quoteTweet', 'data-x-quote-state': 'hide' }, quoteAuthor);
    f.article.append(quote);
    f.controller.sync(f.article);
    assert.ok(!hidden(f.cell), 'A collapsed quoted author cannot hide its surrounding post');
    const nestedAuthor = node('div', { 'data-testid': 'User-Name', 'data-x-block': 'hide' });
    const nested = node('article', { 'data-testid': 'tweet' }, nestedAuthor);
    f.article.append(nested);
    f.controller.sync(nested);
    assert.ok(!hidden(f.cell), 'Nested articles never decide the outer native frame');
    const separate = fixture();
    f.cell.append(separate.article);
    f.author.dataset.xBlock = 'hide';
    f.controller.sync(f.article);
    assert.ok(!hidden(f.cell), 'A visible sibling preserves a shared native cell');
    separate.author.dataset.xBlock = 'hide';
    f.controller.sync(separate.article);
    assert.ok(hidden(f.cell), 'A shared cell collapses only after every owned top-level post is hidden');
    separate.author.dataset.xBlock = '';
    f.controller.sync(separate.article);
    assert.ok(!hidden(f.cell), 'Revealing one sibling restores a shared cell');
}

{
    // The wrapper must be released synchronously before the observer queues new
    // authors by IntersectionObserver visibility, including offscreen recycling.
    for (const changed of ['author-href', 'timestamp-href', 'datetime', 'lang', 'name-text', 'post-text', 'author-replaced', 'article-replaced', 'empty-cell', 'cell-repurposed']) {
        const f = fixture();
        f.author.dataset.xBlock = 'hide';
        f.controller.sync(f.article);
        let record;
        if (changed === 'author-href') record = attribute(f.author.children[0], 'href');
        if (changed === 'timestamp-href') record = attribute(f.permalink, 'href');
        if (changed === 'datetime') record = attribute(f.time, 'datetime');
        if (changed === 'lang') record = attribute(f.text, 'lang');
        if (changed.endsWith('-text')) record = mutation({ nodeType: 3, parentElement: changed === 'name-text' ? f.author : f.text }, 'characterData');
        if (changed === 'author-replaced') {
            f.author.remove();
            record = mutation(f.article, 'childList', { removedNodes: [f.author], addedNodes: [f.article.append(node('div', { 'data-testid': 'User-Name' }))] });
        }
        if (changed === 'article-replaced' || changed === 'empty-cell') {
            f.article.remove();
            record = mutation(f.cell, 'childList', { removedNodes: [f.article], addedNodes: changed === 'empty-cell' ? [] : [f.cell.append(node('article', { 'data-testid': 'tweet' }))] });
        }
        if (changed === 'cell-repurposed') {
            f.cell.setAttribute('data-testid', 'new-native-widget');
            record = attribute(f.cell, 'data-testid');
        }
        assert.ok(f.controller.releaseMutations([record]), `${changed} requests existing coalesced context processing`);
        assert.ok(!hidden(f.cell), `${changed} releases the frame before visibility queuing`);
    }
}

{
    const f = fixture();
    f.author.dataset.xBlock = 'hide';
    f.controller.sync(f.article);
    const badge = node('span', { class: 'x-info-badge' }, node('span'));
    f.author.append(badge);
    assert.equal(f.controller.releaseMutations([mutation(f.author, 'childList', { addedNodes: [badge] })]), false);
    assert.equal(f.controller.releaseMutations([mutation(badge, 'childList', { addedNodes: [node('span')] })]), false);
    const placeholder = node('button', { class: 'x-quote-placeholder x-related-placeholder' });
    f.article.append(placeholder);
    assert.equal(f.controller.releaseMutations([mutation(f.article, 'childList', { addedNodes: [placeholder] })]), false);
    assert.equal(f.controller.releaseMutations([attribute(f.cell, 'data-x-cell-hidden')]), false);
    assert.ok(hidden(f.cell), 'Owned UI, marker changes and ordinary native class churn do not cause a refresh loop');
    f.cell.remove();
    assert.ok(f.controller.releaseMutations([mutation(f.body, 'childList', { removedNodes: [f.cell] })]));
    assert.ok(!hidden(f.cell), 'Detached virtual rows release their marker and retained reference');
    f.body.append(f.cell);
    f.controller.sync(f.article);
    f.cell.setAttribute('data-x-cell-hidden', 'true');
    assert.ok(f.controller.releaseMutations([mutation(f.body, 'childList', { addedNodes: [f.cell] })]));
    assert.ok(!hidden(f.cell), 'A restored or moved row is rederived before being hidden again');
    f.controller.sync(f.article);
    f.cell.remove();
    f.controller.reset();
    assert.ok(!hidden(f.cell), 'Reset also restores a detached row awaiting a removal record');
}

{
    const f = fixture();
    f.author.dataset.xBlock = 'hide';
    f.article.remove();
    f.body.append(f.article);
    f.controller.sync(f.article);
    assert.ok(!hidden(f.cell), 'Posts outside native timeline cells do not affect arbitrary surrounding DOM');
}

// The rebuilt web app: X-Posed marks its list row, post, author group and text
// (shared/x-layout.js). It renders no <time>; the date link sits in the author group.
{
    const body = node('body');
    const anchor = node('div', { 'data-anchor-to-hovered-child': '' }, node('a', { href: '/author' }));
    const date = node('a', { href: '/author/status/123' });
    const author = node('div', { 'data-xp-author': '' }, anchor, date);
    const text = node('div', { 'data-xp-text': '', lang: 'en' });
    const quoteAuthor = node('div', { 'data-xp-author': '' }, node('a', { href: '/quoted' }));
    const quote = node('div', { role: 'link', tabindex: '0', 'data-xp-quote': '' }, node('article', {}, quoteAuthor));
    const article = node('article', { 'data-xp-post': '' }, author, text, quote);
    const cell = node('li', { 'data-xp-cell': '' }, node('div', { role: 'link', 'data-href': '/author/status/123' }, article));
    body.append(cell);
    const controller = createTweetCellVisibility();

    for (const [target, name] of [[text, 'lang'], [date, 'href'], [anchor.children[0], 'href']]) {
        assert.ok(isPostContextAttribute(target, name), `rebuilt app: ${name} rechecks a visible post`);
    }
    quoteAuthor.dataset.xBlock = 'hide';
    controller.sync(article);
    assert.ok(!hidden(cell), 'rebuilt app: a hidden quoted author never removes the quoting row');
    author.dataset.xBlock = 'highlight';
    controller.sync(article);
    assert.ok(!hidden(cell), 'rebuilt app: highlight keeps the row');
    author.dataset.xBlock = 'hide';
    controller.sync(article);
    assert.ok(hidden(cell), 'rebuilt app: a fully filtered post removes its list row');
    author.dataset.xBlock = '';
    controller.sync(article);
    assert.ok(!hidden(cell), 'rebuilt app: clearing the verdict restores the row');
}

console.log('Tweet cell visibility checks passed.');
