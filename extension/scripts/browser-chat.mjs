/** Optional offline Chrome check for badge placement and pointer handling inside Chat. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [adapter, output] = process.argv.slice(2);
if (!adapter || !output) throw new Error('Pass the Stable Chrome QA chrome.mjs path and a fresh output directory.');
const { withExtension } = await import(pathToFileURL(path.resolve(adapter)).href);
const inbox = 'https://x.com/i/chat';
const html = `<!doctype html><meta charset="utf-8"><title>Offline Chat test</title>
<div id="inbox"><template shadowrootmode="open">
<style>
    :host {display:block;width:440px;margin:40px;font:16px system-ui}
    .row {position:relative;padding:16px;border-bottom:1px solid #ddd}
    .line {display:flex;align-items:center;height:28px}
    a {color:inherit;text-decoration:none}
    .overlay {position:absolute;inset:0}
</style>
<div class="row" id="overlay" data-testid="dm-conversation-item-1" aria-description="River, @river, 2d">
    <div data-inbox-row><a class="overlay" href="/i/chat/111-222"></a><div class="line"><span>River</span></div></div>
</div>
<div class="row" id="wrapped" data-testid="dm-conversation-item-2" aria-description="Delta, @delta, 2d">
    <a href="/i/chat/111-333"><div data-inbox-row><div class="line"><span>Delta</span></div></div></a>
</div>
<div class="row" id="group" data-testid="dm-conversation-item-3" aria-description="River, @river, 2d">
    <div data-inbox-row><a class="overlay" href="/i/chat/111-222-333"></a><div class="line"><span>River</span></div></div>
</div>
</template></div>`;

await withExtension('dist/chrome-check', output, async ({ open, newPage }) => {
    const options = await open('options/options.html#panel-blocking', '.xp-profile-select:enabled');
    await options.evaluate(async () => {
        const send = (type, payload) => chrome.runtime.sendMessage({ type, payload });
        if ((await send('GET_CLOUD_CACHE_STATUS')).enabled) throw Error('Sharing must be off');
        for (const [screenName, restId] of [['river', '222'], ['delta', '333']]) {
            const data = { location: 'Switzerland', device: 'Web', timestamp: Date.now(), fromCloud: false,
                meta: { restId, name: screenName, avatarUrl: null, createdAt: '2020-01-01', affiliate: null,
                    affiliateUsername: null, usernameChanges: 0, profileImageShape: 'Circle', blueVerified: false,
                    verified: false, verifiedType: null, identityVerified: false, verifiedSinceMsec: null, protected: false,
                    createdCountryAccurate: true, learnMoreUrl: null } };
            if (!(await send('SET_CACHE', { screenName, data })).success) throw Error('Could not seed test cache');
        }
    });
    const page = await newPage();
    await page.setRequestInterception(true);
    page.on('request', req => {
        if (req.url() === inbox && req.isNavigationRequest()) {
            // Only a fictional public viewer identifier, in the temporary offline profile.
            return req.respond({ status: 200, contentType: 'text/html',
                headers: { 'Set-Cookie': 'twid=u%3D111; Path=/; Secure' }, body: html });
        }
        if (req.url().startsWith('chrome-extension:') || req.url().startsWith('data:')) return req.continue();
        if (req.url().startsWith('https://abs-0.twimg.com/emoji/') && req.resourceType() === 'image') {
            return req.respond({ contentType: 'image/svg+xml',
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#da291c"/><path fill="white" d="M6 2h4v4h4v4h-4v4H6v-4H2V6h4z"/></svg>' });
        }
        return req.abort();
    });
    await page.goto(inbox, { waitUntil: 'domcontentloaded' });
    await page.bringToFront();
    const card = '.x-posed-hovercard-visible';
    const waitCount = count => page.waitForFunction(n =>
        document.querySelector('#inbox').shadowRoot.querySelectorAll('.x-info-badge').length === n, {}, count);
    try {
        await waitCount(2);
        const point = await page.evaluate(() => {
            const root = document.querySelector('#inbox').shadowRoot;
            if (!root.querySelector('#wrapped .x-info-badge') || root.querySelector('#group .x-chat-badge-mount')) {
                throw Error('Unexpected chat mount');
            }
            const link = root.querySelector('#overlay a');
            link.onclick = event => { event.preventDefault(); link.dataset.clicked = 'yes'; };
            const badge = root.querySelector('#overlay .x-badge-details');
            const { x, y, width, height } = badge.getBoundingClientRect();
            const left = x + width / 2, top = y + height / 2;
            if (!badge.contains(root.elementFromPoint(left, top))) throw Error('Badge covered by overlay');
            return { left, top, rowLeft: link.getBoundingClientRect().left + 10 };
        });
        await page.mouse.move(point.left, point.top);
        await page.waitForSelector(card, { visible: true });
        const text = await page.$eval(card, el => el.textContent);
        assert.match(text, /@river/);
        assert.match(text, /Switzerland/);
        assert.doesNotMatch(text, /Waiting to capture/);
        await page.screenshot({ path: path.join(output, 'hover.png') });
        await page.mouse.move(800, 600);
        await page.waitForSelector(card, { hidden: true });
        await page.mouse.click(point.left, point.top);
        await page.waitForSelector(card, { visible: true });
        await page.keyboard.press('Escape');
        await page.waitForSelector(card, { hidden: true });
        const clicked = () => page.evaluate(() =>
            document.querySelector('#inbox').shadowRoot.querySelector('#overlay a').dataset.clicked);
        assert.equal(await clicked(), undefined, 'Badge click must not activate the chat');
        await page.mouse.click(point.rowLeft, point.top);
        assert.equal(await clicked(), 'yes', 'The rest of the row still opens Chat');
        await page.evaluate(() => {
            const root = document.querySelector('#inbox').shadowRoot;
            root.querySelector('#overlay a').setAttribute('href', '/i/chat/999-222');
        });
        await waitCount(1);
        console.log('PASS wrapped and overlay rows, hover, click, dismissal, native link, group and viewer isolation');
    } catch (error) {
        await page.screenshot({ path: path.join(output, 'failed.png') });
        throw error;
    }
});
