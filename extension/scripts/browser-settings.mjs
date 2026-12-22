/** Optional offline integration check for the built extension. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';

const [adapter, output] = process.argv.slice(2);
if (!adapter || !output) throw new Error('Pass the Stable Chrome QA chrome.mjs path and a fresh output directory.');
const { withExtension } = await import(pathToFileURL(path.resolve(adapter)).href);
await withExtension('dist/chrome', output, async ({ open, newPage, chrome, extension }) => {
    console.log('Opening General');
    const page = await newPage();
    const local = 'chrome-extension://' + extension.id + '/options/';
    const requested = [];
    const externalFlags = [];
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => console.error(error.message));
    page.on('console', message => { if (message.type() === 'error') console.warn(message.text()); });
    page.on('request', request => {
        if (request.url().startsWith('https://abs-0.twimg.com/emoji/')) externalFlags.push(request.url());
        if (request.url().startsWith(local)) requested.push(request.url().slice(local.length));
    });
    await page.goto(local + 'options.html');
    await page.bringToFront();
    await page.waitForSelector('#panel-general.active', { visible: true });
    console.log('General ready');
    page.on('dialog', async dialog => { console.log('Unexpected dialog', dialog.type()); await dialog.dismiss(); });
    const picture = async (surface, name) => {
        await surface.screenshot({ path: path.join(output, name + '.png') });
    };
    const blockingLoads = () => requested.filter(name => name === 'graphite-dialog-chunk.js').length;
    const loaded = () => requested.filter(name => name === 'statistics-chunk.js').length;
    const navigate = async panel => {
        console.log('Opening', panel);
        await page.bringToFront();
        await page.evaluate(id => document.querySelector('.xp-nav-item[data-target="panel-' + id + '"]').click(), panel);
        const state = await page.evaluate(() => [
            location.hash, document.querySelectorAll('.xp-panel:not([hidden])').length,
            document.querySelector('.xp-nav-item[aria-current="page"]')?.dataset.target
        ]);
        assert.deepEqual(state, ['#panel-' + panel, 1, 'panel-' + panel]);
    };
    const ready = () => page.waitForFunction(() => {
        const toggles = document.querySelectorAll('#panel-general input, #panel-display input, #opt-badge-size');
        return toggles.length && [...toggles].every(toggle => !toggle.disabled);
    }, { polling: 100 }).catch(async error => {
        console.log(requested, await page.evaluate(() => document.visibilityState));
        await picture(page, 'failed-state');
        throw error;
    });
    const state = () => page.evaluate(() => Object.fromEntries(
        [...document.querySelectorAll('#panel-general input, #panel-display input, #opt-badge-size')]
            .map(el => [el.id, el.type === 'checkbox' ? el.checked : el.value])));
    const toggle = async id => {
        console.log('Changing', id);
        await page.waitForSelector('#' + id + ':enabled');
        await page.$eval('#' + id, input => input.click());
        await page.waitForSelector('#' + id + ':enabled');
        assert.equal(await page.$('.save-status.save-error'), null);
    };

    await ready();
    await page.evaluate(() => document.getElementById('whats-new-close')?.click());
    await navigate('cloud');
    console.log('Waiting for Cloud preference');
    await page.waitForSelector('#opt-cloud-cache:enabled');
    if (await page.$eval('#opt-cloud-cache', el => el.checked)) await toggle('opt-cloud-cache');
    await page.waitForFunction(() => !document.querySelector('#opt-cloud-cache').checked);
    assert.equal(loaded(), 0);
    assert.equal(blockingLoads(), 0);
    const initial = await state();
    assert.equal(Object.keys(initial).length, 13, 'Exercise every General and Display control');
    const expected = {};
    for (const panel of ['general', 'display']) {
        await navigate(panel);
        if (panel === 'display' && initial['opt-flags']) {
            await page.waitForSelector('#badge-preview-badge svg.x-flag-emoji', { visible: true });
            await picture(page, 'preview');
            await toggle('opt-region-labels');
            assert.equal(await page.$eval('#badge-preview-badge .x-region-label', el => el.textContent), 'SEA');
            await picture(page, 'region-preview');
            await toggle('opt-region-labels');
        }
        const ids = await page.$$eval('#panel-' + panel + ' input[type="checkbox"]', inputs => inputs.map(input => input.id));
        for (const id of ids) {
            await toggle(id);
            expected[id] = !initial[id];
        }
    }
    expected['opt-badge-size'] = initial['opt-badge-size'] === 'large' ? 'small' : 'large';
    await page.select('#opt-badge-size', expected['opt-badge-size']);
    await ready();
    console.log('Reloading settings');
    assert.ok(requested.includes('options.js'), JSON.stringify(requested));
    assert.equal(loaded(), 0);
    assert.equal(blockingLoads(), 0);
    assert.deepEqual(externalFlags, [], 'The badge preview must work offline');
    requested.length = 0;
    await page.reload();
    await ready();
    assert.deepEqual(await state(), expected);
    assert.equal(loaded(), 0);
    await picture(page, 'display');
    const popup = await open('popup/popup.html', '#power');
    await popup.waitForSelector('#toggle-enabled:enabled');
    assert.equal(await popup.$eval('#toggle-enabled', input => input.checked), expected['opt-enabled']);
    await popup.$eval('#toggle-enabled', input => input.click());
    await popup.waitForSelector('#toggle-enabled:enabled');
    assert.equal(await popup.$eval('#toggle-enabled', input => input.checked), initial['opt-enabled']);
    await picture(popup, 'popup');
    await page.bringToFront();
    console.log('Checking popup synchronization');
    await page.waitForFunction(value => document.getElementById('opt-enabled').checked === value, { polling: 100 }, initial['opt-enabled']);
    await navigate('blocking');
    await page.waitForSelector('.xp-profile-select:enabled', { visible: true });
    assert.equal(blockingLoads(), 1);
    await picture(page, 'blocking');
    assert.deepEqual(externalFlags, []);
    const { editors, catalogFlags } = await page.evaluate(() => {
        const catalogFlags = [];
        const sources = [...document.querySelectorAll('button.xp-g-source')].map(el => el.id);
        for (const id of sources) {
            document.getElementById(id).click();
            if (!document.getElementById('x-g-editor-title')?.textContent) throw Error('Missing editor ' + id);
            for (const flag of document.querySelectorAll('#x-graphite-panel img.x-flag-emoji')) catalogFlags.push(flag.src);
            document.getElementById('x-g-tab-add').click();
        }
        for (const tab of ['saved', 'allowed', 'behavior', 'add']) {
            const button = document.getElementById('x-g-tab-' + tab);
            button.click();
            if (button.getAttribute('aria-selected') !== 'true') throw Error('Inactive tab ' + tab);
        }
        return { editors: sources, catalogFlags };
    });
    assert.equal(editors.length, 9);
    await page.evaluate(() => {
        const create = [...document.querySelectorAll('.xp-profile-button')].find(button => button.textContent.trim() === 'New');
        create.click();
        const form = document.querySelector('.xp-profile-form');
        form.querySelector('input').value = 'Settings QA';
        form.requestSubmit();
    });
    const profileCreated = () => page.waitForFunction(() =>
        document.querySelector('.xp-profile-value')?.textContent === 'Settings QA' &&
        document.querySelectorAll('.xp-profile-select:enabled').length === 1, { polling: 100 });
    await profileCreated();
    assert.equal(blockingLoads(), 1);
    await page.reload();
    await profileCreated();
    assert.equal(blockingLoads(), 2, 'The Blocking deep link must mount exactly once on reload');
    for (const panel of ['cache', 'about', 'cloud']) await navigate(panel);
    assert.equal(await page.$eval('#opt-cloud-cache', input => input.checked), false);
    assert.equal(loaded(), 0);
    await navigate('stats');
    await page.waitForSelector('#stats-refresh:enabled', { visible: true });
    assert.equal(loaded(), 1);
    await page.evaluate(() => document.getElementById('stats-refresh').click());
    await page.waitForSelector('#stats-refresh:enabled');
    await picture(page, 'statistics');
    await navigate('display');
    await navigate('stats');
    await page.waitForSelector('#stats-refresh:enabled', { visible: true });
    assert.equal(loaded(), 1);
    assert.equal(await page.$$eval('#stats-refresh', nodes => nodes.length), 1);
    requested.length = 0;
    await page.reload();
    await page.waitForSelector('#stats-refresh:enabled', { visible: true });
    assert.equal(loaded(), 1);
    await page.evaluate(() => { location.hash = 'unknown'; });
    await page.waitForSelector('#panel-general.active', { visible: true });
    const release = extension.version.split('.', 2).join('.');
    await checkSetupGuide(open, release, picture);
    await page.bringToFront();
    await checkReleaseShortcuts(page, local, release, ready, picture);
    assert.equal(await page.$eval('#x-g-behavior-repliesOnly', el => el.checked), false);
    await picture(page, 'behavior');
    const behaviorState = () => page.evaluate(() => Object.fromEntries(
        [...document.querySelectorAll('#x-graphite-panel input.xp-g-switch')].map(el => [el.id, el.checked])));
    const behavior = await behaviorState();
    assert.equal(Object.keys(behavior).length, 7);
    for (const id of Object.keys(behavior)) await toggle(id);
    await page.reload();
    await page.waitForSelector('#x-g-tab-behavior');
    await page.evaluate(() => document.getElementById('x-g-tab-behavior').click());
    const saved = await behaviorState();
    for (const [id, value] of Object.entries(behavior)) assert.equal(saved[id], !value, id);
    assert.equal(saved['x-g-behavior-repliesOnly'], true);
    console.log('Checking mixed country actions in the picker, Saved filters and popup');
    const click = selector => page.$eval(selector, element => element.click());
    await click('#x-g-tab-add');
    await click('#x-g-source-countries');
    await page.evaluate(() => {
        window.pickerRenders = 0;
        new MutationObserver(changes => { window.pickerRenders += changes.length; })
            .observe(document.getElementById('x-graphite-panel'), { childList: true });
    });
    const action = country => '#x-g-country-action-' + country;
    const selectAction = async (country, mode) => {
        await page.waitForSelector(action(country) + ':enabled');
        await page.select(action(country), mode);
        await page.waitForFunction((selector, value) => {
            const select = document.querySelector(selector);
            return select && !select.disabled && select.value === value &&
                document.querySelector('.xp-g-status').textContent === 'Changes saved';
        }, { polling: 50 }, action(country), mode);
    };
    for (const [country, mode] of [['france', 'highlight'], ['japan', 'hide']]) {
        await click('#x-g-choice-countries-' + country);
        await selectAction(country, mode);
    }
    const pickerRenders = await page.evaluate(() => window.pickerRenders);
    console.log('Country picker renders for four changes', pickerRenders);
    assert.ok(pickerRenders <= 8, 'The catalog should render at most once pending and once settled per edit');
    await click('#x-g-catalog-selected');
    await picture(page, 'mixed-country-picker');
    await click('#x-g-tab-saved');
    await page.waitForSelector(action('france'));
    // Both names and controls must survive a blocked flag CDN without broken image placeholders.
    await page.waitForFunction(() => !document.querySelector('#x-graphite-panel img.x-flag-emoji'));
    const names = await page.$$eval('.xp-g-value', nodes => nodes.map(node => node.textContent));
    for (const country of ['France', 'Japan']) assert.ok(names.some(name => name.includes(country)));
    await picture(page, 'mixed-saved');
    await page.reload();
    await page.waitForSelector('#x-g-tab-saved');
    await click('#x-g-tab-saved');
    for (const [country, mode] of [['france', 'highlight'], ['japan', 'hide']]) {
        assert.equal(await page.$eval(action(country), el => el.value), mode);
    }
    await page.setViewport({ width: 390, height: 844 });
    await page.$eval(action('france'), el => el.scrollIntoView({ block: 'center' }));
    await picture(page, 'mixed-mobile');
    assert.equal(await page.$eval('#x-graphite-panel', el => el.scrollWidth <= el.clientWidth + 1), true);
    await page.setViewport({ width: 1440, height: 900 });
    const currentPopup = await open('popup/popup.html', '.xp-blocking-mode legend');
    await currentPopup.waitForFunction(() => document.querySelector('.xp-blocking-mode legend')?.textContent.includes('2 country overrides'));
    await picture(currentPopup, 'mixed-popup');
    await page.bringToFront();
    await selectAction('france', 'default');
    await click('#x-g-remove-countries-japan');
    await page.waitForSelector(action('japan'), { hidden: true });
    await currentPopup.waitForFunction(() => document.querySelector('.xp-blocking-mode legend')?.textContent === 'Replies only');
    // Catalog images use the same flag CDN as the timeline. The offline profile
    // blocks those requests. Any URL outside the rendered editors is unexpected.
    const allowedFlags = new Set(catalogFlags);
    assert.deepEqual(externalFlags.filter(url => !allowedFlags.has(url)), []);
    const loadedFlags = new Set(externalFlags).size;
    assert.ok(loadedFlags > 0 && loadedFlags < allowedFlags.size, 'Opening the country picker should load only nearby flags');
    const result = {
        chrome, version: extension.version, controlsPersisted: Object.keys(expected).length,
        behaviorPersisted: Object.keys(saved).length, editors: editors.length, settingsPanels: 7,
        popupSync: true, profileReload: true, pickerRenders, countryActions: true, repliesOnly: true,
        release, setupGuide: true, releaseFocus: true, sharingDisabled: true,
        previewFlagRequests: 0, offlineCatalogFlagRequests: externalFlags.length, uniqueFlagsRequested: loadedFlags, totalFlags: allowedFlags.size,
        initialChartRequests: 0, chartRequestsAfterReopen: 1
    };
    await writeFile(path.join(output, 'settings.json'), JSON.stringify(result, null, 2));
    console.log(result);
});

async function finishTransitions(page) {
    await page.evaluate(() => Promise.all(document.getAnimations()
        .filter(animation => animation.effect.getTiming().iterations !== Infinity)
        .map(animation => animation.finished)));
}

async function checkSetupGuide(open, release, picture) {
    const guide = await open('welcome/welcome.html', '#step-badge:not([hidden])');
    assert.equal(await guide.$eval('#guide-version', el => el.textContent), release);
    await guide.waitForSelector('#sample-badge .guide-country-code');
    const codes = await guide.$$eval('#sample-badge .guide-country-code, #badge-legend .guide-country-code',
        nodes => nodes.map(node => node.textContent));
    assert.equal(codes.length, 2);
    assert.match(codes[0], /^[A-Z]{2}$/);
    assert.equal(codes[0], codes[1]);
    await finishTransitions(guide);
    await picture(guide, 'welcome');
    for (const step of ['card', 'block', 'mode', 'done']) {
        await guide.click('#guide-next');
        await guide.waitForSelector('#step-' + step + ':not([hidden])', { visible: true });
        if (step === 'mode' || step === 'done') {
            await finishTransitions(guide);
            await picture(guide, 'guide-' + step);
        }
    }
    await guide.close();
    console.log('PASS setup guide', release);
}

// Open all three shortcuts from a fresh Settings page so both lazy editor paths run.
async function checkReleaseShortcuts(page, local, release, ready, picture) {
    for (const focusId of ['x-g-editor-title', 'x-g-behavior-hideRelatedPosts', 'x-g-behavior-repliesOnly']) {
        await page.goto(local + 'options.html?whats-new=true');
        await ready();
        const link = '.whats-new-open[data-focus-id="' + focusId + '"]';
        await page.waitForSelector(link, { visible: true });
        if (focusId === 'x-g-editor-title') {
            assert.deepEqual(await page.$$eval('[data-release-version]', nodes =>
                nodes.map(node => node.textContent)), [release, release, release]);
            await finishTransitions(page);
            await picture(page, 'whats-new');
        }
        if (focusId === 'x-g-behavior-hideRelatedPosts') {
            await page.setViewport({ width: 390, height: 844 });
            await finishTransitions(page);
            const banner = await page.$('#whats-new-banner');
            assert.equal(await banner.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
            await banner.screenshot({ path: path.join(output, 'whats-new-mobile.png') });
        }
        await page.click(link);
        await page.waitForFunction(id => {
            const control = document.getElementById(id);
            return control && document.activeElement === control && control.closest('.xp-panel.active') &&
                !location.search.includes('whats-new') && !document.getElementById('whats-new-banner').offsetHeight;
        }, { polling: 50 }, focusId);
        if (focusId === 'x-g-editor-title') {
            assert.equal(await page.$eval('#x-g-editor-title', el => el.textContent), 'Countries');
            await page.reload();
            await ready();
            assert.equal(await page.$eval('#whats-new-banner', el => el.offsetHeight), 0);
        }
        if (focusId === 'x-g-behavior-hideRelatedPosts') {
            assert.equal(await page.$eval('#x-g-behavior-hideRelatedPosts', el => el.getBoundingClientRect().bottom <= innerHeight), true);
            await page.setViewport({ width: 1440, height: 900 });
        }
        console.log('PASS release shortcut', focusId);
    }
}
