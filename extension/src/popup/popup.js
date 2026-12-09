/**
 * Graphite toolbar popup: status, the master switch, and one card for the selected
 * profile's filters. Display and behavior options live in Settings. Both controls here
 * use the same revisioned settings API as the full settings page; optional status
 * requests never block interaction.
 */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES, VERSION, TIMING, STORAGE_KEYS } from '../shared/constants.js';
import { createSnapshotTracker } from '../shared/state-sync.js';
import { dialogIcon } from '../content/dialog-icons.js';
import { createProfileClient, resolveActiveProfileContext } from '../shared/profile-client.js';
import { createProfilePicker } from '../shared/profile-picker.js';
import { PROFILE_MESSAGES } from '../shared/profiles.js';
import { createBlockingModeControl } from '../shared/blocking-mode-control.js';
import { guideUrl } from '../shared/guide-link.js';
import { X_DESIGN, readActiveTabDesign } from '../shared/x-design.js';
import { savedFilterCount, rankedPlaces, sinceLabel } from '../shared/filter-summary.js';
import { flagImageUrl } from '../content/icons.js';

const byId = id => document.getElementById(id);
const snapshots = createSnapshotTracker();
let savingEnabled = false;
let settings = {};
let settingsLoaded = false;
let settingsFailed = false;
let settingsRequest = 0;
let rateStatus = null;
let rateLimitInterval = null;
let closed = false;
let statsGeneration = 0;
let cloudAllowed = false;
let communityTotal = null;
let communityVersion = 0;
let profilePicker = null;
let blockingMode = null;
let blockingModeContext = '';
const profileClient = createProfileClient({
    followEditorSelection: true,
    transport: message => browserAPI.runtime.sendMessage(message),
    onContextChange: () => {
        snapshots.reset();
        settingsLoaded = false;
        renderSettings();
    },
    onSnapshot: snapshot => acceptSettings(snapshot.settings, snapshot.revision)
});

function initialize() {
    for (const slot of document.querySelectorAll('[data-popup-icon]')) {
        slot.replaceChildren(dialogIcon(slot.dataset.popupIcon, 18));
    }
    document.querySelector('.version').textContent = `v${VERSION}`;
    setupEventListeners();
    browserAPI.runtime.onMessage.addListener(handleMessage);
    profilePicker = createProfilePicker({ client: profileClient, label: 'Filter profile' });
    byId('profile-picker-host').append(profilePicker.element);
    profileClient.subscribe(renderFilterSummary);
    browserAPI.storage.onChanged.addListener(handleStorageChange);
    window.addEventListener('pagehide', cleanup, { once: true });
    renderSettings();
    void loadTheme();
    void loadSettings();
    void loadStats();
    void loadFilterStatistics();
    void loadRateLimitStatus();
    void loadTabDesign();
    rateLimitInterval = setInterval(loadRateLimitStatus, TIMING.RATE_LIMIT_CHECK_MS);
}

function cleanup() {
    closed = true;
    statsGeneration++;
    clearInterval(rateLimitInterval);
    browserAPI.runtime.onMessage.removeListener(handleMessage);
    browserAPI.storage.onChanged.removeListener(handleStorageChange);
    profilePicker?.dispose();
    profileClient.dispose();
}

function setStatus(message, error = false) {
    if (closed) return;
    const status = byId('popup-status');
    status.textContent = message;
    status.classList.toggle('error', error);
    status.hidden = !message;
}

function renderSettings() {
    if (closed) return;
    const enabled = settings.enabled !== false;
    const power = byId('toggle-enabled');
    power.checked = settingsLoaded && enabled;
    power.disabled = !settingsLoaded || savingEnabled;
    const state = settingsLoaded ? (enabled ? 'on' : 'off') : (settingsFailed ? 'error' : 'loading');
    byId('filters-card').dataset.state = state;
    byId('power').title = settingsLoaded ? (enabled ? 'Pause X-Posed' : 'Turn X-Posed back on') : '';
    // The card explains only what needs attention: a pause or settings that did not load.
    byId('state-note').hidden = state === 'on' || state === 'loading';
    byId('extension-status').textContent = {
        on: 'X-Posed is on', off: 'X-Posed is paused', error: 'Settings unavailable', loading: 'Loading settings'
    }[state];
    byId('extension-status-description').textContent = {
        on: 'Your saved preferences apply on X.',
        off: 'Nothing shows on X until you turn it back on. Your filters stay saved.',
        error: 'Try again to load your saved preferences.',
        loading: 'Checking your saved preferences.'
    }[state];
    byId('btn-retry-settings').hidden = !settingsFailed;
    renderRateLimit();
    renderBlockingMode();
}

/** The selected profile's saved filter count; the profile picker appears once there is a second profile. */
function renderFilterSummary(state = profileClient.state) {
    if (closed) return;
    byId('profile-picker-host').hidden = !(state?.profiles?.length > 1);
    const count = state?.snapshot ? savedFilterCount(state.snapshot) : null;
    byId('saved-count').textContent = count === null ? '' : (count ? `${count.toLocaleString()} saved` : 'None yet');
}

async function loadFilterStatistics() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_FILTER_STATISTICS });
        if (!closed) renderCaught(response?.success ? response.data : null);
    } catch {
        renderCaught(null);
    }
}

/** How many posts your filters caught, from how many locations since when, and the top four by name. */
function renderCaught(statistics) {
    if (closed) return;
    const total = Number.isSafeInteger(statistics?.totalPosts) && statistics.totalPosts >= 0 ? statistics.totalPosts : null;
    const { top, more } = rankedPlaces(total ? statistics.countryCounts : null);
    const locations = top.length + more;
    byId('caught-number').textContent = total === null ? '–' : total.toLocaleString();
    byId('caught-label').textContent = total === 1 ? 'post caught' : 'posts caught';
    byId('caught-since').textContent = total === null ? 'Statistics are unavailable right now.'
        : total === 0 ? 'Posts your filters catch on X are counted here.'
            : [locations ? `from ${locations.toLocaleString()} location${locations === 1 ? '' : 's'}` : '', sinceLabel(statistics.since)]
                .filter(Boolean).join(' ');
    const items = top.map(place => {
        const item = document.createElement('li');
        item.title = `${place.label}: ${place.count.toLocaleString()} post${place.count === 1 ? '' : 's'}`;
        const flag = flagImageUrl(place.key);
        let marker;
        if (flag) {
            marker = document.createElement('img');
            marker.src = flag;
            marker.alt = '';
            marker.decoding = 'async';
            marker.referrerPolicy = 'no-referrer';
        } else {
            // Regions have no flag.
            marker = document.createElement('span');
            marker.className = 'place-icon popup-icon';
            marker.append(dialogIcon('map', 16));
        }
        const name = document.createElement('span');
        name.className = 'place-name';
        name.textContent = place.label;
        const count = document.createElement('span');
        count.className = 'place-count';
        count.textContent = place.count.toLocaleString();
        item.append(marker, name, count);
        return item;
    });
    const list = byId('caught-places');
    list.replaceChildren(...items);
    list.hidden = !items.length;
}

/** Hide/Highlight for the selected profile: the same control as Settings and the Blocking dialog on X. */
function syncBlockingMode(revision) {
    if (!settingsLoaded) return;
    const context = JSON.stringify([profileClient.state.accountId, profileClient.state.profileId]);
    if (!blockingMode) {
        blockingMode = createBlockingModeControl({ id: 'popup-blocking-mode', settings, revision,
            onChange: payload => profileClient.send({ type: MESSAGE_TYPES.SET_SETTINGS, payload }) });
        byId('blocking-mode-host').append(blockingMode.element);
    } else if (context !== blockingModeContext) {
        blockingMode.reset(settings, revision);
    } else {
        blockingMode.update(settings, revision);
    }
    blockingModeContext = context;
    renderBlockingMode();
}

function renderBlockingMode() {
    if (blockingMode) blockingMode.element.disabled = !settingsLoaded || settings.enabled === false;
}

function acceptSettings(data, revision) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (!snapshots.accept(MESSAGE_TYPES.SETTINGS_UPDATED, revision)) return false;
    settings = data;
    settingsLoaded = true;
    settingsFailed = false;
    renderSettings();
    syncBlockingMode(revision);
    return true;
}

async function loadSettings() {
    const request = ++settingsRequest;
    const retry = byId('btn-retry-settings');
    retry.disabled = true;
    try {
        const context = profileClient.state.ready
            ? { accountId: profileClient.state.accountId, profileId: profileClient.state.profileId }
            : await resolveActiveProfileContext(browserAPI);
        const response = await profileClient.initialize(context);
        if (closed || request !== settingsRequest) return;
        if (response?.success === false || !profileClient.state.ready) {
            throw new Error('Could not read settings');
        }
        // The first status read ran before the tab's account was known.
        void loadRateLimitStatus();
    } catch {
        if (closed || request !== settingsRequest) return;
        settingsFailed = !settingsLoaded;
        if (settingsLoaded) setStatus('Could not refresh settings. Please try again.', true);
    } finally {
        if (!closed && request === settingsRequest) {
            retry.disabled = false;
            renderSettings();
        }
    }
}

async function saveEnabled(value) {
    if (!settingsLoaded || savingEnabled) return;
    const generation = profileClient.state.generation;
    savingEnabled = true;
    renderSettings();
    // The switch itself shows the saved state; only a failure needs words.
    setStatus('');
    try {
        const response = await profileClient.send({
            type: MESSAGE_TYPES.SET_SETTINGS, payload: { enabled: value }
        });
        if (closed || response?.code === 'CANCELLED') return;
        if (!response?.success || !response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
            throw new Error('Save failed');
        }
        // A newer broadcast wins over an older acknowledgement.
        acceptSettings(response.data, response.revision);
    } catch {
        if (generation !== profileClient.state.generation) return;
        setStatus('Could not save this change. Your previous setting is unchanged.', true);
    } finally {
        savingEnabled = false;
        renderSettings();
    }
}

function handleMessage(message) {
    if (profileClient.accept(message) || message?.profileId || Object.values(PROFILE_MESSAGES).includes(message?.type)) return;
    if (message?.type === MESSAGE_TYPES.SETTINGS_UPDATED) {
        acceptSettings(message.payload, message.revision);
    } else if (message?.type === MESSAGE_TYPES.THEME_UPDATED && typeof message.payload === 'string') {
        applyTheme(message.payload);
    }
}

function handleStorageChange(changes, area) {
    if (closed || area !== 'local') return;
    if (changes[STORAGE_KEYS.THEME]?.newValue) applyTheme(changes[STORAGE_KEYS.THEME].newValue);
    const total = changes[STORAGE_KEYS.CLOUD_SERVER_STATS]?.newValue?.data?.totalEntries;
    if (validCount(total)) {
        communityVersion++;
        communityTotal = total;
        if (cloudAllowed) renderCache(total, true);
    }
    // Opting out elsewhere must also stop this popup displaying a community total.
    if (changes[STORAGE_KEYS.CLOUD_CACHE_ENABLED]) void loadStats();
}

function applyTheme(theme) {
    if (!closed) document.documentElement.dataset.xTheme = theme === 'light' ? 'light' : 'dark';
}

async function loadTheme() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_THEME });
        if (response?.theme) applyTheme(response.theme);
    } catch { /* The default Graphite dark theme remains usable. */ }
}

function validCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function renderCache(total, community) {
    if (closed) return;
    const summary = byId('cache-summary');
    summary.dataset.mode = community ? 'community' : 'local';
    summary.setAttribute('aria-label', community ? 'Community cache' : 'Local cache');
    byId('stat-community').textContent = validCount(total) ? total.toLocaleString() : 'Unavailable';
    byId('hero-sub').textContent = community ? 'accounts shared in the community cache' : 'accounts cached on this device';
    summary.querySelector('.cache-art-globe').replaceChildren(dialogIcon(community ? 'globe' : 'database', 18));
}

async function loadLocalStats(generation) {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CACHE, payload: {} });
        if (closed || generation !== statsGeneration) return;
        // A fresh community snapshot may have arrived while the local fallback loaded.
        if (cloudAllowed && validCount(communityTotal)) { renderCache(communityTotal, true); return; }
        renderCache(response?.success && validCount(response.size) ? response.size : null, false);
    } catch {
        if (!closed && generation === statsGeneration && !(cloudAllowed && validCount(communityTotal))) renderCache(null, false);
    }
}

async function loadStats() {
    const generation = ++statsGeneration;
    const version = communityVersion;
    cloudAllowed = false;
    try {
        const [status, cached] = await Promise.all([
            browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CLOUD_CACHE_STATUS }),
            browserAPI.storage.local.get(STORAGE_KEYS.CLOUD_SERVER_STATS).catch(() => ({}))
        ]);
        if (closed || generation !== statsGeneration) return;
        cloudAllowed = status?.success === true && status.enabled === true && status.configured === true;
        if (!cloudAllowed) { await loadLocalStats(generation); return; }
        const total = cached?.[STORAGE_KEYS.CLOUD_SERVER_STATS]?.data?.totalEntries;
        if (version === communityVersion && validCount(total)) communityTotal = total;
        if (validCount(communityTotal)) renderCache(communityTotal, true);

        // One stale-while-revalidate request per opening, not recurring cloud polling.
        const beforeRefresh = communityVersion;
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CLOUD_SERVER_STATS });
        if (closed || generation !== statsGeneration) return;
        const updated = response?.success ? response.serverStats?.totalEntries : null;
        if (beforeRefresh === communityVersion && validCount(updated)) communityTotal = updated;
        if (validCount(communityTotal)) renderCache(communityTotal, true);
        else await loadLocalStats(generation);
    } catch {
        if (closed || generation !== statsGeneration) return;
        if (cloudAllowed && validCount(communityTotal)) renderCache(communityTotal, true);
        else await loadLocalStats(generation);
    }
}

async function loadRateLimitStatus() {
    try {
        // X limits each signed-in account; ask for the one this popup was opened on.
        const accountId = profileClient.state.ready ? profileClient.state.accountId : null;
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS, payload: { accountId } });
        if (closed || typeof response?.isRateLimited !== 'boolean') return;
        rateStatus = response;
        renderRateLimit();
    } catch { /* A failed status read must not claim the API is healthy. */ }
}

/** Small header indicator: lookup health, or how long X keeps limiting them. */
function renderRateLimit() {
    const indicator = byId('api-status');
    // Never claim health before a status read, and say nothing while X-Posed is paused.
    indicator.hidden = !rateStatus || (settingsLoaded && settings.enabled === false);
    if (indicator.hidden) return;
    if (!rateStatus.isRateLimited) {
        indicator.dataset.state = 'ok';
        byId('api-status-text').textContent = 'API OK';
        indicator.title = 'No rate limits active. Lookups are working.';
        return;
    }
    const reset = new Date(rateStatus.resetTime).getTime();
    const remaining = Number.isFinite(rateStatus.remainingMs) ? rateStatus.remainingMs
        : (Number.isFinite(reset) ? reset - Date.now() : 0);
    const minutes = Math.ceil(remaining / 60000);
    indicator.dataset.state = 'limited';
    byId('api-status-text').textContent = minutes > 0 ? `API limited · ${minutes} min` : 'API limited';
    indicator.title = minutes > 0
        ? `X is limiting lookups. They resume in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
        : 'X is limiting lookups. Waiting for X to allow requests again.';
}

/** Which X design the active tab runs, so screenshots and reports can say so. */
async function loadTabDesign() {
    const design = await readActiveTabDesign(browserAPI);
    if (closed || !design) return;
    const chip = byId('x-design');
    const isNew = design === X_DESIGN.NEW;
    chip.textContent = isNew ? 'New X design' : 'Classic X design';
    chip.title = `This tab shows X’s ${isNew ? 'new' : 'classic'} design. X-Posed works with both.`;
    chip.hidden = false;
}

/** Open the setup guide on this popup's profile, like Settings. */
async function openGuide(event) {
    event.preventDefault();
    try {
        await browserAPI.tabs.create({ url: guideUrl(browserAPI, profileClient.state) });
        // Firefox mobile leaves the toolbar surface open after the new tab appears.
        try { window.close(); } catch { /* Some hosts do not allow self-close. */ }
    } catch {
        setStatus('Could not open the setup guide. Please try again.', true);
    }
}

async function openSettings(blocking = false) {
    const button = byId(blocking ? 'btn-blocking' : 'btn-options');
    button.disabled = true;
    try {
        const url = new URL(browserAPI.runtime.getURL('options/options.html'));
        const context = profileClient.state;
        if (context.accountId) url.searchParams.set('accountId', context.accountId);
        if (context.profileId) url.searchParams.set('profileId', context.profileId);
        if (blocking) url.hash = 'panel-blocking';
        await browserAPI.tabs.create({ url: url.href });
        // Firefox mobile leaves the toolbar surface open after the new tab appears.
        try { window.close(); } catch { /* Some hosts do not allow self-close. */ }
    } catch {
        setStatus('Could not open settings. Please try again.', true);
    } finally {
        if (!closed) button.disabled = false;
    }
}

function setupEventListeners() {
    byId('toggle-enabled').addEventListener('change', event => { void saveEnabled(event.target.checked); });
    byId('btn-retry-settings').addEventListener('click', () => { void loadSettings(); });
    byId('btn-options').addEventListener('click', () => { void openSettings(); });
    byId('link-guide').addEventListener('click', event => { void openGuide(event); });
    byId('btn-blocking').addEventListener('click', () => { void openSettings(true); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize);
else initialize();
