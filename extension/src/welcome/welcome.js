/**
 * X-Posed setup guide: badge, account card, select countries, hide or highlight, done.
 * Every choice saves at once through the same profile client as Settings and the popup.
 */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES, featureVersion } from '../shared/constants.js';
import { createProfileClient, resolveActiveProfileContext } from '../shared/profile-client.js';
import { dialogIcon } from '../content/dialog-icons.js';
import { glyph } from '../content/icons.js';
import { deriveSelection, profileNote } from './picker-state.js';
import { mountSamplePost, mountLegendIcons, sampleCaption, closeSampleCard } from './sample-view.js';
import { mountPicker } from './picker-view.js';

const STEPS = ['badge', 'card', 'block', 'mode', 'done'];
const byId = id => document.getElementById(id);
let current = null;
let snapshot = null;
let selection = deriveSelection(null);
let picker = null;
let cardSample = null;
let saveState = 'idle';
let modePending = false;
let shareHintTimer = null;

const profileClient = createProfileClient({
    followEditorSelection: true,
    transport: message => browserAPI.runtime.sendMessage(message),
    onSnapshot: next => render(next)
});

function render(next) {
    snapshot = next;
    selection = deriveSelection(next);
    // Taps wait for the saved filters, so nothing is written against an empty view.
    if (next) picker?.render(selection);
    renderMode();
    renderDone();
    renderSave();
}

function countriesText(total) {
    return total === 1 ? '1 country selected' : `${total.toLocaleString()} countries selected`;
}

function renderSave() {
    const line = byId('guide-save');
    line.replaceChildren();
    if (current !== 'block' && current !== 'mode') return;
    if (current === 'block') {
        const total = document.createElement('b');
        total.textContent = countriesText(selection.total);
        line.append(total);
    }
    const labels = { saving: 'Saving…', saved: 'Saved', error: 'Couldn’t save. Please try again.' };
    if (saveState !== 'idle') {
        if (line.childNodes.length) line.append(' · ');
        const status = document.createElement('span');
        status.className = saveState === 'saved' ? 'is-saved' : saveState === 'error' ? 'is-error' : '';
        status.textContent = labels[saveState];
        line.append(status);
    }
}

function setSaveState(state) {
    saveState = state;
    renderSave();
}

function renderMode() {
    const highlight = snapshot?.settings?.highlightBlockedTweets === true;
    for (const input of document.querySelectorAll('input[name="guide-mode"]')) {
        // While a save runs, keep the reader's choice checked and keep focus where it is.
        if (!modePending) input.checked = snapshot ? (input.value === 'highlight') === highlight : false;
        input.disabled = !snapshot;
        input.setAttribute('aria-disabled', String(!snapshot || modePending));
    }
}

function renderDone() {
    const chips = byId('done-chips');
    const selected = document.createElement('span');
    selected.textContent = selection.total ? countriesText(selection.total) : 'No countries selected yet';
    const mode = document.createElement('span');
    mode.textContent = snapshot?.settings?.highlightBlockedTweets === true ? 'Default · Highlight' : 'Default · Hide';
    chips.replaceChildren(selected, mode);
}

async function saveMode(highlight) {
    if (!snapshot || modePending || (snapshot.settings?.highlightBlockedTweets === true) === highlight) return;
    modePending = true;
    renderMode();
    setSaveState('saving');
    let saved = false;
    try {
        const response = await profileClient.send({ type: MESSAGE_TYPES.SET_SETTINGS, payload: { highlightBlockedTweets: highlight } });
        saved = response?.success === true;
        setSaveState(saved ? 'saved' : 'error');
    } catch {
        setSaveState('error');
    } finally {
        modePending = false;
        // A choice made while the save ran wins once it has finished.
        const wanted = document.querySelector('input[name="guide-mode"]:checked')?.value;
        if (saved && wanted && (wanted === 'highlight') !== (snapshot?.settings?.highlightBlockedTweets === true)) {
            void saveMode(wanted === 'highlight');
        } else {
            renderMode();
        }
    }
}

function showStep(id, { focus = true } = {}) {
    if (current === 'card' && id !== 'card') closeSampleCard();
    current = id;
    saveState = 'idle';
    const index = STEPS.indexOf(id);
    for (const step of STEPS) byId(`step-${step}`).hidden = step !== id;
    for (const item of document.querySelectorAll('.guide-progress li')) {
        const position = STEPS.indexOf(item.dataset.for);
        item.classList.toggle('is-current', position === index);
        item.classList.toggle('is-done', position < index);
        if (position === index) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
    }
    const back = byId('guide-back');
    back.disabled = index === 0;
    back.setAttribute('aria-hidden', String(index === 0));
    byId('guide-next').textContent = id === 'done' ? 'Open X' : 'Next';
    byId('guide-settings').hidden = id !== 'done';
    byId('guide-skip').hidden = id === 'done';
    renderSave();
    window.scrollTo(0, 0);
    const heading = byId(`h-${id}`);
    if (focus) heading.focus({ preventScroll: true });
    byId('guide-status').textContent = `Step ${index + 1} of ${STEPS.length}: ${heading.textContent}`;
    // Show the card right away where people can hover; on touch screens it is a bottom
    // sheet that would cover Back and Next, so it waits for a tap. Waits for the transition.
    if (id === 'card' && !window.matchMedia?.('(hover: none)').matches) {
        setTimeout(() => { if (current === 'card') cardSample?.openCard(); }, 450);
    }
}

/** A short note under a sample control: on X it acts, here it only explains. */
function showHint(control, text) {
    document.querySelector('.guide-share-hint')?.remove();
    const hint = document.createElement('div');
    hint.className = 'guide-share-hint';
    hint.setAttribute('role', 'status');
    hint.textContent = text;
    document.body.append(hint);
    const box = control.getBoundingClientRect();
    const width = hint.offsetWidth;
    hint.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 8))}px`;
    hint.style.top = `${box.bottom + 10}px`;
    clearTimeout(shareHintTimer);
    shareHintTimer = setTimeout(() => hint.remove(), 3200);
}

const showShareHint = button => showHint(button, 'Works on any post on X');

/** The sample card's quick filters show the guide's real filters; taps only explain. */
const demoCard = {
    getState: () => ({ ...(snapshot?.filters || {}), settings: snapshot?.settings || {} }),
    onAction: control => showHint(control, control.closest('.x-posed-allowlist-button')
        ? 'On X, the shield keeps this account visible, whatever your filters say.'
        : 'On X, this adds or removes the filter in one tap.')
};

async function loadTheme() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_THEME });
        document.documentElement.dataset.xTheme = response?.theme === 'light' ? 'light' : 'dark';
    } catch { /* The dark Graphite theme stays. */ }
}

function setupStaticParts() {
    byId('guide-version').textContent = featureVersion();
    document.title = 'Welcome to X-Posed ' + featureVersion();
    for (const caption of document.querySelectorAll('[data-sample-caption]')) caption.textContent = sampleCaption();
    mountLegendIcons(byId('badge-legend'));
    for (const item of document.querySelectorAll('.guide-features li[data-icon]')) {
        const icon = document.createElement('span');
        icon.className = 'guide-feature-icon';
        icon.setAttribute('aria-hidden', 'true');
        // Share uses the badge's own Share glyph, so the tile matches what people see on X.
        icon.append(item.dataset.icon === 'share' ? glyph('share', 18) : dialogIcon(item.dataset.icon, 18));
        item.prepend(icon);
    }
    if (window.matchMedia?.('(hover: none)').matches) {
        const word = document.querySelector('[data-hover-word]');
        if (word) word.textContent = 'Tap';
    }
}

function setupNavigation() {
    byId('guide-next').addEventListener('click', () => {
        const index = STEPS.indexOf(current);
        if (current === 'done') {
            void browserAPI.tabs.create({ url: 'https://x.com/home' });
            return;
        }
        showStep(STEPS[index + 1]);
    });
    byId('guide-back').addEventListener('click', () => {
        const index = STEPS.indexOf(current);
        if (index > 0) showStep(STEPS[index - 1]);
    });
    byId('guide-skip').addEventListener('click', () => showStep('done'));
    byId('guide-settings').addEventListener('click', () => { void browserAPI.runtime.openOptionsPage(); });
    byId('open-sample-card').addEventListener('click', () => cardSample?.openCard());
    for (const input of document.querySelectorAll('input[name="guide-mode"]')) {
        input.addEventListener('change', () => { if (input.checked) void saveMode(input.value === 'highlight'); });
    }
}

async function initialize() {
    setupStaticParts();
    mountSamplePost(byId('sample-badge'), { onShareHint: showShareHint, demoCard });
    cardSample = mountSamplePost(byId('sample-card'), { onShareHint: showShareHint, demoCard });
    picker = mountPicker(byId('picker'), {
        send: message => profileClient.send(message),
        onStatus: setSaveState,
        announce: text => { byId('guide-status').textContent = text; }
    });
    setupNavigation();
    browserAPI.runtime.onMessage.addListener(message => { profileClient.accept(message); });
    profileClient.subscribe(state => {
        const note = profileNote(state.profiles, state.profileId);
        for (const line of document.querySelectorAll('[data-profile-note]')) {
            line.textContent = note;
            line.hidden = !note;
        }
    });
    showStep('badge', { focus: false });
    render(null);
    void loadTheme();
    try {
        await profileClient.initialize(await resolveActiveProfileContext(browserAPI));
    } catch {
        setSaveState('error');
    }
}

void initialize();
