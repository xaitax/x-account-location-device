/** Offline Chrome integration for region icons, per-country actions and confirmed thread replies. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';

const [adapter, output, artwork] = process.argv.slice(2);
if (!adapter || !output) throw new Error('Pass the Stable Chrome QA adapter and a fresh output directory.');
const { withExtension } = await import(pathToFileURL(path.resolve(adapter)).href);
const accounts = [
    ['River', 'Japan'], ['Garden', 'France'], ['Night', 'Japan'], ['Studio', 'Japan'],
    ['Delta', 'Southeast Asia'], ['Copper', 'North America'], ['Daylight', 'Africa'], ['Train', 'Europe']
];
const root = '/river/status/10';
const relationPath = '/i/api/graphql/offline/ThreadFixture';
const icons = new Map();
if (artwork) {
    for (const id of ['1f30d', '1f30e', '1f30f', '1f1ea-1f1fa', '1f1ef-1f1f5', '1f1eb-1f1f7']) {
        icons.set(id + '.svg', await readFile(path.join(artwork, id + '.svg')));
    }
}

function feed(modern) {
    const rows = accounts.map(([name], index) => {
        const id = String((index + 1) * 10);
        const handle = name.toLowerCase();
        const url = '/' + handle + '/status/' + id;
        const text = '<div dir="auto" data-testid="tweetText" lang="' + (id === '20' ? 'es' : 'en') + '">Post ' + id + '</div>';
        const links = '<div><a href="/' + handle + '"><div dir="auto">' + name + '</div></a></div>' +
            '<div><a href="/' + handle + '"><span dir="ltr">@' + handle + '</span></a></div>';
        if (modern) return '<li><div role="link" data-href="' + url + '"><article id="post' + id + '">' +
            '<div class="x-middot-group"><div data-anchor-to-hovered-child>' + links + '</div>' +
            '<a href="' + url + '">1m</a></div>' + text.replace('data-testid="tweetText"', '') + '</article></div></li>';
        return '<li data-testid="cellInnerDiv"><article id="post' + id + '" data-testid="tweet">' +
            '<div data-testid="User-Name">' + links + '<a href="' + url + '"><time>1m</time></a></div>' + text + '</article></li>';
    });
    return '<!doctype html><html' + (modern ? ' data-app-version="test"' : '') + '><meta charset="utf-8">' +
        '<title>Offline thread</title><link rel="icon" href="data:,"><style>body{background:#101923;color:#f7f9fa;font:16px system-ui;margin:24px}' +
        'main{margin:auto;width:min(530px,100%)}ul{list-style:none;padding:0}article{padding:12px;border-bottom:1px solid #384552}' +
        'article>div:first-child,[data-anchor-to-hovered-child]{display:flex;align-items:center;gap:6px}' +
        'article>div+div{margin-top:4px} a{color:inherit;text-decoration:none}</style><main><ul>' + rows.join('') + '</ul></main></html>';
}

await withExtension('dist/chrome-check', output, async ({ newPage, open }) => {
    const options = await open('options/options.html', '#panel-general');
    const send = async (type, payload) => {
        const result = await options.evaluate((type, payload) => chrome.runtime.sendMessage({ type, payload,
            profileContext: { profileId: 'default', accountId: null } }), type, payload);
        assert.equal(result?.success, true, type + ' ' + (result?.error || ''));
        return result;
    };
    assert.equal((await send('GET_CLOUD_CACHE_STATUS')).enabled, false);
    for (const [name, location] of accounts) {
        const data = { location, device: 'Web', timestamp: Date.now(), locationAccurate: true, fromCloud: false };
        await send('SET_CACHE', { screenName: name.toLowerCase(), data });
    }
    const set = settings => send('SET_SETTINGS', settings);
    for (const [country, mode] of [['Japan', 'hide'], ['France', 'highlight']]) {
        await send('SET_BLOCKED_COUNTRIES', { action: 'add', country });
        await set({ countryAction: { country, mode } });
    }
    for (const modern of [false, true]) {
        const layout = modern ? 'new' : 'classic';
        await set({ repliesOnly: true, hideRelatedPosts: false, highlightBlockedTweets: false,
            shortRegionLabels: false, badgeSize: 'medium', profileEnrichment: false });
        const page = await newPage();
        await page.setViewport({ width: 900, height: 840 });
        const unexpected = [];
        const posts = [['20', '10'], ['30', '20'], ['40', '90'], ['50', '10'], ['60', '20']].map(([id, parent]) => ({
            __typename: 'Tweet', rest_id: id, ...(modern ? { reply_to_results: { rest_id: parent } }
                : { legacy: { in_reply_to_status_id_str: parent } })
        }));
        await page.setRequestInterception(true);
        page.on('request', request => {
            const url = new URL(request.url());
            if (url.protocol === 'chrome-extension:' || url.protocol === 'data:') return request.continue();
            if (url.hostname === 'x.com' && url.pathname === root && request.isNavigationRequest()) {
                return request.respond({ contentType: 'text/html', body: feed(modern) });
            }
            if (url.hostname === 'x.com' && url.pathname === relationPath) {
                return request.respond({ contentType: 'application/json', body: JSON.stringify({ data: { posts } }) });
            }
            if (url.hostname === 'abs-0.twimg.com' && request.resourceType() === 'image') {
                return request.respond({ contentType: 'image/svg+xml', body: icons.get(path.basename(url.pathname)) ||
                    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle fill="#499de0" cx="8" cy="8" r="7"/></svg>' });
            }
            unexpected.push(url.pathname);
            return request.abort();
        });
        const wait = (fn, ...args) => page.waitForFunction(fn, { polling: 50, timeout: 5000 }, ...args);
        const verdicts = expected => wait(values => values.every((value, i) => {
            const post = document.getElementById('post' + (i + 1) * 10);
            return post?.querySelector('[data-x-screen-name]')?.dataset.xBlock === value;
        }), expected);
        const picture = async name => (await page.$('main')).screenshot({ path: path.join(output, layout + '-' + name + '.png') });
        const visit = url => page.evaluate(path => {
            history.pushState({}, '', path);
            window.dispatchEvent(new PopStateEvent('popstate'));
        }, url);
        try {
            await page.goto('https://x.com' + root);
            await page.bringToFront();
            await wait(() => document.querySelectorAll('article .x-info-badge').length === 8);
            await verdicts(['', '', '', '']);
            const sources = await page.$$eval('.x-info-badge .x-flag img', images =>
                images.map(img => img.src.split('/').pop().replace('.svg', '')));
            assert.deepEqual(sources.slice(-4), ['1f30f', '1f30e', '1f30d', '1f1ea-1f1fa']);
            await picture('globes');
            console.log('PASS', layout, 'region globe mapping and unconfirmed rows');
            // Exercise the page script’s ordinary response collection. No event is injected into the extension.
            await page.evaluate(async url => { await (await fetch(url)).json(); }, relationPath);
            await verdicts(['', 'highlight', 'hide', '']);
            await wait(() => document.getElementById('post30').getBoundingClientRect().height === 0);
            await picture('mixed');
            await send('SET_BLOCKED_LANGUAGES', { action: 'add', language: 'es' });
            await wait(() => document.querySelector('#post20')?.dataset.xLangBlock === 'hide');
            await send('SET_ALLOWED_USERS', { action: 'add', username: 'garden' });
            await verdicts(['', '', 'hide', '']);
            await wait(() => !document.querySelector('#post20')?.dataset.xLangBlock);
            await send('SET_BLOCKED_LANGUAGES', { action: 'remove', language: 'es' });
            await send('SET_ALLOWED_USERS', { action: 'remove', username: 'garden' });
            await verdicts(['', 'highlight', 'hide', '']);
            console.log('PASS', layout, 'language Hide and Always Show take priority');
            await set({ highlightBlockedTweets: true });
            await wait(() => document.querySelectorAll('article .x-info-badge').length >= 7);
            await verdicts(['', 'highlight', 'hide', '']);
            await set({ countryAction: { country: 'Japan', mode: 'default' } });
            await verdicts(['', 'highlight', 'highlight', '']);
            await set({ countryAction: { country: 'Japan', mode: 'hide' } });
            await verdicts(['', 'highlight', 'hide', '']);
            await set({ hideRelatedPosts: true });
            await wait(() => document.querySelector('#post60')?.dataset.xRelatedBlock === 'hide');
            assert.equal(await page.$eval('#post20', post => post.dataset.xRelatedBlock), undefined,
                'A matching opened post must not collapse the whole thread');
            await set({ hideRelatedPosts: false });
            await wait(() => !document.querySelector('[data-x-related-block="hide"]'));
            await visit('/garden/status/20');
            await verdicts(['', '', 'hide', '']);
            await visit('/home');
            await verdicts(['', '', '', '']);
            await wait(() => [...document.querySelectorAll('article')].every(el =>
                el.getBoundingClientRect().height > 0 && el.querySelectorAll('.x-info-badge').length === 1));
            console.log('PASS', layout, 'direct, nested, unrelated, focal, override reset and Home');
            for (const badgeSize of ['small', 'medium', 'large']) {
                await set({ shortRegionLabels: true, badgeSize });
                await wait(size => document.querySelectorAll('.x-info-badge[data-size="' + size + '"] .x-region-label').length === 3, badgeSize);
                assert.deepEqual(await page.$$eval('.x-region-label', labels => labels.map(el => el.textContent)), ['SEA', 'NAM', 'AFR']);
                assert.equal(await page.$eval('#post50 .x-badge-details', button => button.getAttribute('aria-label').includes('Southeast Asia')), true);
                assert.equal(await page.$$eval('.x-region-label', labels => labels.every(el =>
                    el.getBoundingClientRect().right <= el.nextElementSibling.getBoundingClientRect().left)), true);
                await picture('labels-' + badgeSize);
            }
            await set({ repliesOnly: false });
            await verdicts(['hide', 'highlight', 'hide', 'hide']);
            await set({ repliesOnly: true });
            await verdicts(['', '', '', '']);
            assert.deepEqual(unexpected, []);
            console.log('PASS', layout, 'three sizes, global mode, no unexpected traffic');
        } catch (error) {
            console.log(await page.$$eval('article', rows => rows.map(row => [row.id, row.querySelector('[data-x-country]')?.dataset.xCountry, row.querySelector('[data-x-screen-name]')?.dataset.xBlock,
                row.dataset.xRelatedBlock, row.querySelectorAll('.x-info-badge').length, row.getBoundingClientRect().height])));
            await page.screenshot({ path: path.join(output, 'failure.png') });
            throw error;
        } finally {
            await page.close();
        }
    }
});
