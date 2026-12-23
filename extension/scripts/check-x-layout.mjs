/** Rebuilt-app layout checks. No browser, dependencies or traffic. */
import assert from 'node:assert/strict';

// A structural DOM double with compound selectors (tag, #id, .class, [attr],
// [attr="value"], [attr^="value"], [attr$="value"]) and comma lists. The fixtures
// mirror markup recorded from the signed-in rebuilt app on 2026-12-08 and, for author
// blocks, quote cards and phones, on 2026-12-21; browser QA covers layout.
class Node {
    parentElement = null;
    get parentNode() { return this.parentElement; }
    get nextSibling() {
        const siblings = this.parentElement?.childNodes || [];
        return siblings[siblings.indexOf(this) + 1] || null;
    }
    get isConnected() { return !!this.parentElement?.isConnected; }
    remove() {
        if (!this.parentElement) return;
        this.parentElement.childNodes.splice(this.parentElement.childNodes.indexOf(this), 1);
        this.parentElement = null;
    }
}

class Text extends Node {
    nodeType = 3;
    constructor(value) { super(); this.value = value; }
    get textContent() { return this.value; }
}

function parseSelector(part) {
    const simple = part.trim();
    const attribute = /\[([\w-]+)(?:([\^$]?=)"([^"]*)")?\]/g;
    // Ids and classes are read outside attribute values: [href^="#icon"] is not an id.
    const outside = simple.replace(attribute, '');
    return {
        tag: /^[a-z][a-z0-9]*/i.exec(simple)?.[0]?.toUpperCase() || null,
        id: /#([\w-]+)/.exec(outside)?.[1] || null,
        classes: [...outside.matchAll(/\.([\w-]+)/g)].map(match => match[1]),
        attributes: [...simple.matchAll(attribute)].map(([, name, operator, value]) => ({ name, operator, value }))
    };
}

class Style {
    values = new Map();
    setProperty(name, value) { this.values.set(name, String(value)); }
    getPropertyValue(name) { return this.values.get(name) ?? ''; }
}

class Element extends Node {
    nodeType = 1;
    childNodes = [];
    attributes = new Map();
    style = new Style();

    constructor(tag, attributes = {}) {
        super();
        this.tagName = tag.toUpperCase();
        for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, String(value));
    }

    get children() { return this.childNodes.filter(node => node.nodeType === 1); }
    get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
    get id() { return this.getAttribute('id') || ''; }
    hasAttribute(name) { return this.attributes.has(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }

    append(...nodes) {
        for (const node of nodes) {
            const child = typeof node === 'string' ? new Text(node) : node;
            child.remove();
            child.parentElement = this;
            this.childNodes.push(child);
        }
    }

    insertBefore(node, ref) {
        node.remove();
        node.parentElement = this;
        const index = ref ? this.childNodes.indexOf(ref) : -1;
        if (index < 0) this.childNodes.push(node);
        else this.childNodes.splice(index, 0, node);
        return node;
    }

    matches(selector) {
        return selector.split(',').some(part => {
            const { tag, id, classes, attributes } = parseSelector(part);
            if (tag && tag !== this.tagName) return false;
            if (id && this.getAttribute('id') !== id) return false;
            const own = (this.getAttribute('class') || '').split(/\s+/);
            if (classes.some(name => !own.includes(name))) return false;
            return attributes.every(({ name, operator, value }) => {
                if (!this.hasAttribute(name)) return false;
                if (operator === '=') return this.getAttribute(name) === value;
                if (operator === '^=') return this.getAttribute(name).startsWith(value);
                if (operator === '$=') return this.getAttribute(name).endsWith(value);
                return true;
            });
        });
    }

    closest(selector) {
        for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
        return null;
    }

    contains(node) {
        for (let current = node; current; current = current.parentElement) if (current === this) return true;
        return false;
    }

    querySelectorAll(selector) {
        const found = [];
        const walk = element => {
            for (const child of element.children) {
                if (child.matches(selector)) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class Root extends Element {
    get isConnected() { return true; }
}

class Document {
    nodeType = 9;
    constructor(appVersion) {
        this.documentElement = new Root('html', appVersion ? { 'data-app-version': appVersion } : {});
        this.body = new Element('body');
        this.documentElement.append(this.body);
    }
    querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
    querySelector(selector) { return this.documentElement.querySelector(selector); }
}

const h = (tag, attributes = {}, ...children) => {
    const element = new Element(tag, attributes);
    element.append(...children);
    return element;
};

globalThis.document = new Document('f62c27b40df90c4a4fe23444d5a10f6f75b4af1e');
const {
    XP_ROLE, isXWebApp, markXWebRoles, xwebBadgeSlot, xwebScreenName, xwebNameField, xwebHandleIn,
    viewerProfileLink, viewerHandleFromNav, keepBadgeRoom
} = await import('../src/shared/x-layout.js');

// --- Fixtures, shaped like the recorded markup ---
/** X's checkmark: premium (blue), business (gold) or government (grey). */
const checkmark = kind => h('span', { 'aria-label': 'Verified account', role: 'button' },
    h('svg', {}, h('use', { href: `#icon-verified-${kind}-color` })));

/**
 * A post's author block: avatar, then X's "-author" line with name and handle, then
 * "· time". Desktop wraps the block in X's profile hover card; phones render it bare (#107).
 */
function authorGroup(handle, name, time, statusPath, check = 'premium', { hover = true } = {}) {
    const line = h('div', { id: '_r_2or_-author' },
        h('span', {}, h('a', { class: 'x-link', href: `/${handle}` }, h('div', { dir: 'auto' }, h('span', {}, name))),
            h('div', {}, ...(check ? [checkmark(check)] : []))),
        h('span', {}, h('a', { class: 'x-link', href: `/${handle}`, tabindex: '-1' }, h('span', { dir: 'ltr' }, `@${handle}`))));
    const anchor = h('div', hover ? { id: 'base-ui-_r_2oq_', 'data-anchor-to-hovered-child': '' } : {},
        h('div', {}, h('a', { class: 'x-link', href: `/${handle}`, tabindex: '-1' },
            h('div', { class: 'x-avatar' }, h('img', { alt: `@${handle}` })))),
        line);
    const date = h('span', {}, h('a', { class: 'x-link', id: '_r_2os_-time', href: statusPath }, time));
    return { group: h('div', { class: 'x-middot-group' }, anchor, date), anchor, date, line };
}

/**
 * A quoted author's block. The whole quote card is one link, so the block has no links,
 * and its avatar is a hidden image. Phones again render it without the hover card (#107).
 */
function quoteAuthorGroup(handle, name, time, check = 'premium', { hover = true } = {}) {
    const anchor = h('div', hover ? { id: 'base-ui-_r_5k_', 'data-anchor-to-hovered-child': '' } : {},
        h('div', { 'aria-hidden': 'true' }, h('img', { alt: name })),
        h('div', {},
            h('span', {}, h('div', { dir: 'auto' }, h('span', {}, name)),
                h('div', {}, ...(check ? [h('svg', {}, h('use', { href: `#icon-verified-${check}-color` }))] : []))),
            h('span', {}, h('span', { dir: 'ltr' }, `@${handle}`))));
    const date = h('span', {}, h('span', { id: '_r_5l_', 'data-base-ui-tooltip-trigger': '' }, time));
    return { group: h('div', {}, anchor, date), anchor, date };
}

function post(handle, name, id, { text = 'Post text', lang = 'en', quote = null, check = 'premium', hover = true } = {}) {
    const path = `/${handle}/status/${id}`;
    const author = authorGroup(handle, name, 'Nov 6', path, check, { hover });
    const body = h('div', { class: 'whitespace-pre-wrap', dir: 'auto', lang }, h('span', {}, text));
    const article = h('article', {}, h('div', {}, h('div', { 'data-post-avatar': 'true' })), author.group, body);
    if (quote) article.append(quote.frame);
    const wrapper = h('div', { role: 'link', 'data-href': path, tabindex: '0', 'data-navigation-stop': '' },
        h('a', { 'aria-hidden': 'true', href: path, tabindex: '-1' }), article);
    return { row: h('li', { 'data-index': '0' }, wrapper), wrapper, article, author, body };
}

function quoteCard(handle, name, id, nested = null, { check = 'premium', hover = true } = {}) {
    const path = `/${handle}/status/${id}`;
    const author = quoteAuthorGroup(handle, name, '5h', check, { hover });
    const body = h('div', { class: 'whitespace-pre-wrap', dir: 'auto', lang: 'ja' }, h('span', {}, 'Quoted text'));
    const article = h('article', {}, h('div', {}, author.group), body);
    if (nested) article.append(nested.frame);
    const frame = h('div', { role: 'link', 'data-href': path, 'data-slot': 'embedded-tweet-frame', tabindex: '0' },
        h('a', { 'aria-hidden': 'true', href: path }), article);
    return { frame, article, author, body };
}

function userCell(handle, name, { check = null } = {}) {
    const nameRow = h('span', {}, h('a', { class: 'x-link', href: `/${handle}` }, h('div', { dir: 'auto' }, h('span', {}, name))),
        ...(check ? [checkmark(check)] : []));
    const handleRow = h('span', {}, h('a', { class: 'x-link', href: `/${handle}` }, h('span', { dir: 'ltr' }, `@${handle}`)));
    const block = h('div', { id: 'base-ui-_r_3f4_' }, nameRow, handleRow);
    const follow = h('div', {}, h('button', { 'aria-label': `Follow @${handle}` }, h('span', {}, 'Follow')));
    const row = h('div', {}, block, follow);
    const cell = h('div', { role: 'link', 'data-href': `/${handle}`, tabindex: '0', 'data-navigation-stop': '' },
        h('a', { 'aria-hidden': 'true', href: `/${handle}` }),
        h('a', { class: 'x-link', href: `/${handle}` }, h('div', { class: 'x-avatar' }, h('img', { alt: `@${handle}` }))),
        h('div', {}, row, h('div', { class: 'whitespace-pre-wrap', dir: 'auto' }, h('span', {}, 'Bio '),
            h('a', { class: 'x-link', href: '/worldlibertyfi' }, '@worldlibertyfi'))));
    return { item: h('li', { 'data-index': '0' }, cell), cell, block, row, follow, handleRow };
}

function profileHeader(handle, name) {
    const heading = h('h1', { dir: 'auto' }, h('span', {}, name));
    const handleNode = h('span', { dir: 'ltr' }, `@${handle}`);
    const followsYou = h('div', {}, 'Follows you');
    const handleRow = h('span', {}, handleNode, followsYou);
    const block = h('div', {}, h('span', {}, heading, h('div', {}, h('span', { 'aria-label': 'Verified account' }))), handleRow);
    return { header: h('div', {}, h('div', {}, block)), block, heading, handleNode, handleRow, followsYou };
}

function nav(handle) {
    const item = (label, href, icon) => h('a', { 'aria-label': label, href },
        h('span', {}, h('span', {}, h('svg', { 'data-icon': icon }), h('svg', { 'data-icon': `${icon}-fill` })),
            h('span', {}, h('span', { 'data-label': label }, label))));
    const profile = item('Profile', `/${handle}`, 'icon-person');
    return { nav: h('nav', { 'aria-label': 'Primary' }, item('Home', '/home', 'icon-home'), profile), profile };
}

const resetPage = () => {
    document.body.childNodes.forEach(child => { child.parentElement = null; });
    document.body.childNodes = [];
};
const main = (...children) => {
    const element = h('main', {}, ...children);
    document.body.append(h('div', {}, element));
    return element;
};

// --- Detection: the classic app never gets marks ---
{
    const classic = new Document(null);
    assert.equal(isXWebApp(classic), false);
    assert.equal(isXWebApp(document), true);
    const saved = globalThis.document;
    globalThis.document = classic;
    const { row, article } = post('alice', 'Alice', '1001');
    classic.body.append(h('main', {}, h('ul', {}, row)));
    assert.equal(markXWebRoles(classic), false, 'the classic app is left alone');
    assert.equal(article.hasAttribute(XP_ROLE.POST), false);
    globalThis.document = saved;
}

// --- Posts, text, rows and quotes ---
{
    resetPage();
    const nestedQuote = quoteCard('carol', 'Carol', '3003');
    const quote = quoteCard('bob', 'Bob', '2002', nestedQuote);
    const timeline = post('alice', 'Alice', '1001', { quote });
    main(h('ul', {}, timeline.row));
    assert.equal(markXWebRoles(document), true);

    assert.ok(timeline.article.hasAttribute(XP_ROLE.POST), 'top-level article is a post');
    assert.ok(timeline.row.hasAttribute(XP_ROLE.CELL), 'its list item is the row');
    assert.ok(timeline.author.group.hasAttribute(XP_ROLE.AUTHOR), 'the middot group is the author');
    assert.ok(!timeline.author.anchor.hasAttribute(XP_ROLE.AUTHOR), 'the hover anchor itself is not');
    assert.ok(timeline.body.hasAttribute(XP_ROLE.TEXT), 'post text carries lang');
    assert.ok(!timeline.wrapper.hasAttribute(XP_ROLE.QUOTE), 'the row link is not a quote');
    assert.ok(!timeline.wrapper.hasAttribute(XP_ROLE.USER_CELL), 'a status row is not a person');

    assert.ok(quote.frame.hasAttribute(XP_ROLE.QUOTE), 'embedded frame is a quote');
    assert.ok(!quote.article.hasAttribute(XP_ROLE.POST), 'a quoted article is not a post row');
    assert.ok(quote.author.group.hasAttribute(XP_ROLE.AUTHOR), 'quoted author is marked');
    assert.ok(quote.body.hasAttribute(XP_ROLE.TEXT), 'quoted text is marked');
    assert.ok(nestedQuote.frame.hasAttribute(XP_ROLE.QUOTE), 'a quote inside a quote is a quote');
    assert.ok(!nestedQuote.article.hasAttribute(XP_ROLE.POST));

    // Display-name text links inside a post are never treated as post text.
    const linked = h('a', { href: '/alice' }, h('div', { dir: 'auto', lang: 'en' }, 'Name'));
    timeline.article.append(linked);
    markXWebRoles(linked);
    assert.ok(!linked.children[0].hasAttribute(XP_ROLE.TEXT));

    // Slots and names
    assert.deepEqual(xwebBadgeSlot(timeline.author.group), { target: timeline.author.group, ref: timeline.author.date },
        'post badge sits after the hover anchor, before the time');
    assert.equal(xwebScreenName(timeline.author.group), 'alice');
    assert.equal(xwebScreenName(quote.author.group), 'bob');
    assert.equal(xwebNameField(timeline.author.group).textContent, 'Alice');

    // Quote cards link as a whole, so their authors have no links of their own.
    assert.ok(nestedQuote.author.group.hasAttribute(XP_ROLE.AUTHOR), 'an author quoted inside a quote is marked');
    assert.equal(xwebScreenName(nestedQuote.author.group), 'carol');
    assert.deepEqual(xwebBadgeSlot(quote.author.group), { target: quote.author.group, ref: quote.author.date },
        'a quoted author\'s badge sits after the hover anchor, before the time');
    assert.equal(xwebNameField(quote.author.group).textContent, 'Bob', 'a quoted author\'s name has no link');
    assert.equal(document.querySelectorAll(`[${XP_ROLE.AUTHOR}]`).length, 3, 'one author block per account shown');

    // A hover card without a profile link outside quote cards is never an author.
    const stray = h('div', { 'data-anchor-to-hovered-child': '' }, h('span', { dir: 'ltr' }, '@mallory'));
    const strayRow = h('div', {}, stray);
    timeline.body.append(strayRow);
    markXWebRoles([stray]);
    assert.ok(!strayRow.hasAttribute(XP_ROLE.AUTHOR));
    strayRow.remove();

    // Author blocks never sit in post text: a mention there is not an author, with or
    // without its own link, in a post or in a quote card (which links as a whole).
    const mention = (handle, linked) => {
        const label = h('span', { dir: 'ltr' }, `@${handle}`);
        const card = h('div', { 'data-anchor-to-hovered-child': '' }, linked ? h('a', { href: `/${handle}` }, label) : label);
        return h('span', {}, card);
    };
    const mentions = [mention('dave', false), mention('erin', true)];
    quote.body.append(mentions[0]);
    timeline.body.append(mentions[1]);
    markXWebRoles(document.body);
    assert.ok(!mentions[0].hasAttribute(XP_ROLE.AUTHOR), 'a mention in quoted text is not the quoted author');
    assert.ok(!mentions[1].hasAttribute(XP_ROLE.AUTHOR), 'a linked mention in post text is not an author');
    assert.equal(document.querySelectorAll(`[${XP_ROLE.AUTHOR}]`).length, 3, 'mentions add no author blocks');
    for (const node of mentions) node.remove();
}

// --- Phones: the same author blocks without X's hover cards (issue #107) ---
{
    resetPage();
    const nestedQuote = quoteCard('carol', 'Carol', '3003', null, { hover: false });
    const quote = quoteCard('bob', 'Bob', '2002', nestedQuote, { hover: false });
    const phone = post('alice', 'Alice', '1001', { quote, hover: false });
    main(h('ul', {}, phone.row));
    markXWebRoles(document);
    assert.equal(document.querySelectorAll('[data-anchor-to-hovered-child]').length, 0);
    for (const [author, handle, name] of [[phone.author, 'alice', 'Alice'], [quote.author, 'bob', 'Bob'],
        [nestedQuote.author, 'carol', 'Carol']]) {
        assert.ok(author.group.hasAttribute(XP_ROLE.AUTHOR), `@${handle}'s author block is marked on a phone`);
        assert.ok(!author.anchor.hasAttribute(XP_ROLE.AUTHOR));
        assert.equal(xwebScreenName(author.group), handle);
        assert.equal(xwebNameField(author.group).textContent, name);
        assert.deepEqual(xwebBadgeSlot(author.group), { target: author.group, ref: author.date },
            `@${handle}'s badge sits after the author block, before the time`);
    }
    assert.equal(document.querySelectorAll(`[${XP_ROLE.AUTHOR}]`).length, 3, 'nothing else is an author');

    // A hidden image that does not start an author block (a quoted photo) is not an author.
    const photo = h('div', {}, h('div', { 'aria-hidden': 'true' }, h('img', { alt: '' })), h('div', {}, 'Photo'));
    quote.article.append(photo);
    markXWebRoles([photo]);
    assert.ok(!quote.article.hasAttribute(XP_ROLE.AUTHOR) && !photo.hasAttribute(XP_ROLE.AUTHOR));
}

// --- A post rendered in parts is marked once its author arrives ---
{
    resetPage();
    const late = post('dave', 'Dave', '4004');
    const article = late.article;
    article.childNodes.splice(article.childNodes.indexOf(late.author.group), 1);
    late.author.group.parentElement = null;
    main(h('ul', {}, late.row));
    markXWebRoles(document);
    assert.ok(article.hasAttribute(XP_ROLE.POST));
    assert.ok(!late.author.group.hasAttribute(XP_ROLE.AUTHOR));
    article.insertBefore(late.author.group, late.body);
    markXWebRoles([late.author.anchor.children[1]]);
    assert.ok(late.author.group.hasAttribute(XP_ROLE.AUTHOR), 'an addition inside a post re-marks the post');
}

// --- A display name that looks like a handle is not the handle (issue #40) ---
{
    resetPage();
    const tricky = post('anurag_vb', '@anurag', '5005');
    main(h('ul', {}, tricky.row));
    markXWebRoles(document);
    assert.equal(xwebScreenName(tricky.author.group), 'anurag_vb');
    assert.equal(xwebHandleIn(tricky.author.group).handle, 'anurag_vb');
}

// --- Focal post: the anchor shares a row with X's buttons ---
{
    resetPage();
    const focal = authorGroup('elonmusk', 'Elon Musk', '4:47 PM · Nov 6, 2026', '/elonmusk/status/2118732082843435305');
    const more = h('button', { 'aria-label': 'More' });
    const box = h('div', {}, focal.anchor, h('div', {}, more));
    const article = h('article', {}, h('div', {}, box), h('div', { dir: 'auto', lang: 'en' }, 'Focal text'), focal.date);
    main(h('div', { tabindex: '-1', 'data-navigation-stop': '' }, article));
    markXWebRoles(document);
    assert.ok(article.hasAttribute(XP_ROLE.POST), 'a focal article is a post');
    assert.ok(box.hasAttribute(XP_ROLE.AUTHOR), 'the anchor parent is the author');
    assert.deepEqual(xwebBadgeSlot(box), { target: box, ref: more.parentElement });
}

// --- People rows ---
{
    resetPage();
    const person = userCell('DonaldJTrumpJr', 'Donald Trump Jr.');
    main(h('ul', {}, person.item));
    markXWebRoles(document);
    assert.ok(person.cell.hasAttribute(XP_ROLE.USER_CELL));
    assert.ok(!person.item.hasAttribute(XP_ROLE.CELL), 'a people row is not a post row');
    assert.equal(xwebScreenName(person.cell), 'DonaldJTrumpJr', 'the row link names the account, not a bio mention');
    assert.deepEqual(xwebBadgeSlot(person.cell), { target: person.row, ref: person.follow },
        'the badge sits after the name block, outside its hover trigger');

    // The name block is X's profile-card trigger, so the badge stays outside it and the
    // stylesheet draws it right after the handle, as classic X does.
    const handleLink = person.handleRow.children[0];
    const marked = () => person.cell.querySelectorAll(`[${XP_ROLE.HANDLE}]`);
    assert.deepEqual(marked(), [handleLink], 'only the handle link is marked, never the name or a bio mention');

    // X re-renders the handle in a new link: the new one is marked and the old mark goes.
    const handleText = handleLink.querySelector('span[dir="ltr"]');
    const rerendered = h('a', { class: 'x-link', href: '/DonaldJTrumpJr' }, handleText);
    person.handleRow.insertBefore(rerendered, null);
    markXWebRoles([rerendered]);
    assert.deepEqual(marked(), [rerendered], 'one handle per row after X re-renders it');

    // A row without a handle (still rendering) is a person but has nothing to mark.
    const partial = userCell('partial', 'Partial');
    partial.handleRow.children[0].remove();
    main(h('ul', {}, partial.item));
    markXWebRoles([partial.item]);
    assert.ok(partial.cell.hasAttribute(XP_ROLE.USER_CELL));
    assert.equal(partial.cell.querySelector(`[${XP_ROLE.HANDLE}]`), null);

    // Blocked and Muted accounts render the same rows in a settings dialog.
    const muted = userCell('someone', 'Someone');
    document.body.append(h('div', { 'data-base-ui-portal': '' }, h('div', { role: 'dialog' }, h('ul', {}, muted.item))));
    markXWebRoles([muted.item]);
    assert.ok(muted.cell.hasAttribute(XP_ROLE.USER_CELL));

    // App routes are never accounts.
    const route = h('div', { role: 'link', 'data-href': '/explore' });
    main(route);
    markXWebRoles([route]);
    assert.ok(!route.hasAttribute(XP_ROLE.USER_CELL));
}

// --- Room for the badge after a people row's handle ---
{
    const observed = new Set();
    let report = null;
    globalThis.ResizeObserver = class {
        constructor(callback) { report = entries => callback(entries, this); }
        observe(target) { observed.add(target); }
        unobserve(target) { observed.delete(target); }
    };
    const person = userCell('roomy', 'Roomy');
    main(h('ul', {}, person.item));
    const badge = h('span', { class: 'x-info-badge' });
    person.row.insertBefore(badge, person.follow);
    keepBadgeRoom(badge);
    assert.ok(observed.has(badge), 'the badge is watched for size changes');
    report([{ target: badge, borderBoxSize: [{ inlineSize: 78.4 }] }]);
    assert.equal(person.row.style.getPropertyValue('--xp-badge-room'), '79px',
        'its row learns the room to keep after the handle, in whole pixels');
    report([{ target: badge, borderBoxSize: [{ inlineSize: 0 }] }]);
    assert.equal(person.row.style.getPropertyValue('--xp-badge-room'), '79px', 'a collapsed badge keeps the last room');

    badge.remove();
    report([{ target: badge, borderBoxSize: [{ inlineSize: 0 }] }]);
    assert.ok(!observed.has(badge), 'a removed badge is no longer watched');
    delete globalThis.ResizeObserver;
}

// --- The stylesheet draws the badge from these marks ---
{
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('../src/styles/badges.css', import.meta.url), 'utf8');
    const start = css.indexOf('@supports (anchor-name:');
    assert.ok(start > 0, 'browsers without anchor positioning keep the in-flow badge');
    const block = css.slice(start);
    assert.ok(block.includes(`[${XP_ROLE.HANDLE}]`) && block.includes('--xp-badge-room'),
        'the anchored badge follows the marked handle, which keeps the measured room');
    assert.ok(block.includes(`:has([${XP_ROLE.HANDLE}])`),
        'a row is only re-laid out once its handle is marked');

    // X insets each post in a full-width frame inside its list row, and one row can hold a
    // whole conversation. The highlighted post's own frame carries the highlight.
    const content = readFileSync(new URL('../src/styles/content.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const highlight = content.slice(content.indexOf('/* Resilient block/highlight'), content.indexOf('/* Quote media reaches'));
    const inRow = `:not([${XP_ROLE.CELL}] *)`;
    const outsideCollapse = ':not([data-x-post-collapse])';
    const frameRule = `:is([${XP_ROLE.CELL}], [${XP_ROLE.CELL}] div):has(> article[${XP_ROLE.POST}]${outsideCollapse}:is(.x-tweet-highlighted, ` +
        `[data-x-lang-block="highlight"]), > article[${XP_ROLE.POST}]${outsideCollapse} [data-x-block="highlight"])`;
    for (const property of ['background-color: var(--xp-filter-surface)', 'box-shadow: inset var(--xp-filter-rail-width)']) {
        const rules = highlight.split('}').filter(rule => rule.includes(property));
        assert.equal(rules.length, 1, `one highlight rule sets ${property}`);
        assert.ok(rules[0].includes(frameRule), `a highlighted post's own frame carries ${property}`);
        assert.ok(!rules[0].includes(`[${XP_ROLE.CELL}]:has(article`), 'a row never lights up every post it holds');
        assert.ok(rules[0].includes(`.x-tweet-highlighted${inRow}${outsideCollapse}`) &&
            rules[0].includes(`article[${XP_ROLE.POST}]${inRow})${outsideCollapse}:has([data-x-block="highlight"])`) &&
            rules[0].includes(`article[${XP_ROLE.POST}]${inRow})${outsideCollapse}[data-x-lang-block="highlight"]`),
        `a post inside a row never paints ${property} a second time, inset`);
    }

    // Hiding one post of a conversation row takes its padded, bordered frame along (issue #86),
    // for exactly the states that hide the post itself, and never the row with its other posts.
    // A post that also replies to or quotes a filtered post shows its "Show post" placeholder
    // instead, so its frame stays, as its row does in tweet-cell-visibility.js (issue #100).
    const rules = content.replace(/\/\*[\s\S]*?\*\//g, '').split('}').map(rule => rule.split('{'))
        .filter(parts => parts.length === 2).map(([selector, body]) => ({ selector: selector.trim(), body }));
    const frameRules = rules.filter(rule => rule.selector.startsWith(`[${XP_ROLE.CELL}] div:has(`));
    assert.equal(frameRules.length, 1, 'one rule hides the frame of a hidden post');
    assert.match(frameRules[0].body, /display:\s*none\s*!important/);
    const hidden = frameRules[0].selector;
    const branches = hidden.slice(hidden.indexOf(':has(') + 5, hidden.lastIndexOf(')')).split(/,\s*(?=>)/).map(part => part.trim());
    const framePost = `> article[${XP_ROLE.POST}]:not([data-x-related-block="hide"], [data-x-related-block="shown"])`;
    assert.deepEqual(branches, [`${framePost}.x-tweet-blocked`, `${framePost} [data-x-block="hide"]`,
        `${framePost}[data-x-lang-block="hide"]`], 'every hidden state keeps the frame of a post showing its placeholder');
}

// --- Profile header ---
{
    resetPage();
    const profile = profileHeader('elonmusk', 'Elon Musk');
    const pageTitle = h('div', {}, h('h1', {}, 'Post'));
    main(pageTitle, profile.header);
    markXWebRoles(document);
    assert.ok(profile.block.hasAttribute(XP_ROLE.AUTHOR) && profile.block.hasAttribute(XP_ROLE.PROFILE));
    assert.ok(!pageTitle.hasAttribute(XP_ROLE.AUTHOR), 'a page title is not a profile header');
    assert.equal(xwebScreenName(profile.block), 'elonmusk');
    assert.equal(xwebNameField(profile.block), profile.heading);
    assert.deepEqual(xwebBadgeSlot(profile.block), { target: profile.handleRow, ref: profile.followsYou },
        'the badge follows the handle, before "Follows you"');

    // A heading whose nearby handle is a link (a post) is not a profile header.
    resetPage();
    const linked = h('div', {}, h('h1', {}, 'Name'), h('a', { href: '/x' }, h('span', { dir: 'ltr' }, '@x')));
    main(linked);
    markXWebRoles(document);
    assert.ok(!linked.hasAttribute(XP_ROLE.AUTHOR));
}

// --- Signed-in account from the side navigation ---
{
    resetPage();
    const { nav: sidebar, profile } = nav('xaitax');
    document.body.append(sidebar);
    assert.equal(viewerProfileLink(document), profile);
    assert.equal(viewerProfileLink(sidebar), profile);
    assert.equal(viewerHandleFromNav(document), 'xaitax');

    // X-Posed's cloned Blocking link drops the icon name and never stands in.
    resetPage();
    const clone = h('nav', {}, h('a', { href: '#' }, h('svg', {})));
    document.body.append(clone);
    assert.equal(viewerHandleFromNav(document), null);

    // The classic app's test id still wins where it exists.
    const classicLink = h('a', { 'data-testid': 'AppTabBar_Profile_Link', href: '/classic_me' });
    document.body.append(h('nav', {}, classicLink));
    assert.equal(viewerHandleFromNav(document), 'classic_me');
}

// --- Checkmarks belong to the account they sit next to (issue #92) ---
{
    const { hasVerifiedBadge, hasGovernmentBadge } = await import('../src/content/verified-badge.js');
    resetPage();
    const unchecked = quoteCard('bob', 'Bob', '2002', null, { check: null });
    const checked = post('alice', 'Alice', '1001', { quote: unchecked });
    const grey = quoteCard('dave', 'Dave', '4004', null, { check: 'government' });
    const plain = post('carol', 'Carol', '3003', { check: null, quote: grey });
    const gold = userCell('erin', 'Erin', { check: 'business' });
    const person = userCell('frank', 'Frank');
    main(h('ul', {}, checked.row, plain.row), h('ul', {}, gold.item, person.item));
    markXWebRoles(document);
    assert.equal(hasVerifiedBadge(checked.author.group), true, 'a blue check');
    assert.equal(hasVerifiedBadge(unchecked.author.group), false, 'a quoted account without a check of its own');
    assert.equal(hasVerifiedBadge(plain.author.group), false, 'a quote’s check never verifies the account quoting it');
    assert.equal(hasVerifiedBadge(grey.author.group), true, 'a grey check');
    assert.equal(hasGovernmentBadge(grey.author.group), true, 'grey checks are still told apart');
    assert.equal(hasGovernmentBadge(checked.author.group), false);
    assert.equal(hasVerifiedBadge(gold.cell), true, 'a gold check in a people row');
    assert.equal(hasVerifiedBadge(person.cell), false);
    person.row.append(h('span', { class: 'x-info-badge' }, h('svg', {}, h('use', { href: '#icon-verified-premium-color' }))));
    assert.equal(hasVerifiedBadge(person.cell), false, 'X-Posed’s own badge is not the account’s check');

    // The classic app draws one svg check inside the author's own name header.
    const classicHeader = (...children) => h('div', { 'data-testid': 'User-Name' },
        h('div', {}, h('a', { href: '/someone' }, h('span', {}, 'Someone')), ...children));
    const classicCheck = fill => h('svg', { 'data-testid': 'icon-verified' }, h('g', {}, h('path', fill ? { fill } : {})));
    assert.equal(hasVerifiedBadge(classicHeader(classicCheck())), true);
    assert.equal(hasVerifiedBadge(classicHeader()), false);
    assert.equal(hasGovernmentBadge(classicHeader(classicCheck('#829aab'))), true);
    assert.equal(hasGovernmentBadge(classicHeader(classicCheck())), false);
    const affiliation = h('div', { role: 'link', tabindex: '0' }, classicCheck());
    assert.equal(hasVerifiedBadge(classicHeader(affiliation)), false, 'an affiliation’s badge is not the account’s check');
}

console.log('x-layout checks passed');
