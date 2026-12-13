/**
 * Full settings page. Blocking shares the same Graphite editor as the on-X dialog.
 * All writes use the existing background API and revisioned snapshots.
 */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES, VERSION, featureVersion, STORAGE_KEYS, TIMING, CACHE_CONFIG } from '../shared/constants.js';
import { dialogIcon } from '../content/dialog-icons.js';
import { deviceIcon, glyph, locationIcon } from '../content/icons.js';
import { BADGE_SIZES, normalizeBadgeSize, applyBadgeAppearance } from '../shared/badge-appearance.js';
import { setupNav } from './navigation.js';
import { createLazyPanel } from './lazy-panel.js';
import { createBackupActions } from './backup-actions.js';
import { createCloudSettings } from './cloud-settings.js';
import { FILTER_SOURCES } from '../shared/filter-registry.js';
import { createProfileClient, resolveActiveProfileContext } from '../shared/profile-client.js';
import { createProfilePicker } from '../shared/profile-picker.js';
import { guideUrl } from '../shared/guide-link.js';

const TOGGLES = [
    ['opt-enabled', 'enabled', true],
    ['opt-debug', 'debugMode', false],
    ['opt-badge-background', 'showBadgeBackground', true],
    ['opt-flags', 'showFlags', true],
    ['opt-region-labels', 'shortRegionLabels', false],
    ['opt-devices', 'showDevices', true],
    ['opt-vpn', 'showVpnIndicator', true],
    ['opt-capture-button', 'showCaptureButton', true],
    ['opt-info-icon', 'showInfoIcon', true],
    ['opt-click-details', 'hovercardTrigger', 'hover'],
    ['opt-sidebar-link', 'showSidebarBlockerLink', true],
    ['opt-changelog-on-update', 'openChangelogOnUpdate', true]
];

// Presentation order and copy stay local; storage and messaging identifiers are shared.
const LISTS = Object.entries({
    countries: 'country filters', regions: 'region filters', accounts: 'account filters', tags: 'display-name filters',
    bioTags: 'bio-text filters', links: 'domain and URL filters', pcf: 'account-label filters',
    languages: 'post-language filters', affiliations: 'organization filters', allowedUsers: 'always-show accounts'
}).map(([kind, label]) => ({ ...FILTER_SOURCES.find(source => source.kind === kind), label }));

const elements = Object.fromEntries(Object.entries({
    optBadgeSize: 'opt-badge-size',
    badgePreviewExample: 'badge-preview-example',
    badgePreviewBadge: 'badge-preview-badge',
    badgePreviewDescription: 'badge-preview-description',
    optCloudCache: 'opt-cloud-cache',
    cloudStatusIndicator: 'cloud-status-indicator',
    cloudStatusText: 'cloud-status-text',
    cloudStats: 'cloud-stats',
    cloudTotalEntries: 'cloud-total-entries',
    cloudLookups: 'cloud-lookups',
    cloudHits: 'cloud-hits',
    cloudContributions: 'cloud-contributions',
    cloudUnconfigured: 'cloud-unconfigured',
    cloudActions: 'cloud-actions',
    btnSyncToCloud: 'btn-sync-to-cloud',
    syncStatus: 'sync-status',
    rateLimitBanner: 'rate-limit-banner',
    rateLimitTime: 'rate-limit-time',
    cacheSize: 'cache-size',
    btnClearCache: 'btn-clear-cache',
    btnExportCache: 'btn-export-cache',
    btnImportData: 'btn-import-data',
    importFileInput: 'import-file-input',
    importStatus: 'import-status',
    version: 'version',
    saveStatus: 'save-status'
}).map(([key, id]) => [key, document.getElementById(id)]));

let currentSettings = {};
let settingsLoaded = false;
let saveStatusTimeout = null;
let rateLimitMonitorInterval = null;
let profilePicker = null;
let configurationRequest = 0;
const profileClient = createProfileClient({
    followEditorSelection: true,
    transport: message => browserAPI.runtime.sendMessage(message),
    onContextChange: () => {
        settingsLoaded = false;
        profilePicker?.element.remove();
        blocking.reset();
        const host = document.getElementById('blocking-editor');
        host.textContent = 'Loading your filters...';
        host.setAttribute('aria-busy', 'true');
        for (const [id] of TOGGLES) document.getElementById(id).disabled = true;
        elements.optBadgeSize.disabled = true;
    },
    onSnapshot: (snapshot, state) => applyProfileSnapshot(snapshot, state)
});

const isOpen = id => document.getElementById(id)?.classList.contains('active');
const statistics = createLazyPanel({
    host: document.getElementById('stats-panel-body'),
    isActive: () => isOpen('panel-stats'),
    load: () => import('./statistics.js'),
    mount: ({ mountStatistics }, host) => mountStatistics(host),
    retryLabel: 'Reload statistics'
});
const blocking = createLazyPanel({
    host: document.getElementById('blocking-editor'),
    isActive: () => settingsLoaded && isOpen('panel-blocking'),
    load: () => import('../content/graphite-dialog.js'),
    mount: mountBlockingEditor,
    retryLabel: 'Reload filters',
    onReady: () => applyPendingReleaseNavigation()
});
const loadStatistics = statistics.refresh;
const loadCloudCacheStatus = createCloudSettings(elements, showSaveStatus);
let applyPendingReleaseNavigation;
const { exportBackup, handleImportFile } = createBackupActions({
    elements, lists: LISTS, profileClient, showSaveStatus,
    async reload() {
        const loaded = await loadConfiguration();
        await Promise.all([loadCacheStats(), loadStatistics(), loadTheme(), loadCloudCacheStatus()]);
        return loaded;
    }
});

async function initialize() {
    for (const slot of document.querySelectorAll('[data-settings-icon]')) {
        slot.replaceChildren(dialogIcon(slot.dataset.settingsIcon, 20));
    }
    elements.version.textContent = VERSION;
    for (const label of document.querySelectorAll('[data-release-version]')) label.textContent = featureVersion();
    const cacheDays = Math.round(CACHE_CONFIG.EXPIRY_MS / (24 * 60 * 60 * 1000));
    document.getElementById('cache-expiry').textContent = `Up to ${cacheDays} days`;
    for (const [id] of TOGGLES) document.getElementById(id).disabled = true;
    elements.optBadgeSize.disabled = true;
    elements.optCloudCache.disabled = true;
    applyPendingReleaseNavigation = setupNav({ getBlockingEditor: () => blocking.view, loadBlocking: blocking.refresh, loadStatistics });
    setupEventListeners();
    browserAPI.runtime.onMessage.addListener(handleMessage);
    profilePicker = createProfilePicker({ client: profileClient, manage: true });
    window.addEventListener('beforeunload', () => {
        browserAPI.runtime.onMessage.removeListener(handleMessage);
        blocking.destroy();
        statistics.destroy();
        clearTimeout(saveStatusTimeout);
        profilePicker?.dispose();
        profileClient.dispose();
    });

    // The page is usable before slow status requests finish.
    void loadTheme();
    void checkWhatsNew();
    void watchCloudStats();
    void loadCacheStats();
    window.addEventListener('focus', loadStatistics);
    void loadCloudCacheStatus();
    void loadRateLimitStatus();
    startRateLimitMonitor();
    await loadConfiguration();
}

function applySettingsToInputs() {
    for (const [id, key, fallback] of TOGGLES) {
        const input = document.getElementById(id);
        input.checked = key === 'hovercardTrigger'
            ? currentSettings[key] === 'click'
            : (currentSettings[key] ?? fallback) === true;
    }
    elements.optBadgeSize.value = normalizeBadgeSize(currentSettings.badgeSize);
    renderBadgePreview();
}

/** Use the actual badge classes and artwork, without interactive controls or lookups. */
function renderBadgePreview(settings = currentSettings) {
    const badge = elements.badgePreviewBadge;
    const details = document.createElement('span');
    details.className = 'x-badge-details';
    const shown = [];
    const appendIcon = (parent, className, icon, description) => {
        const span = document.createElement('span');
        span.className = className;
        if (icon) span.append(icon);
        parent.append(span);
        if (description) shown.push(description);
    };
    if (settings.showFlags !== false) {
        if (settings.shortRegionLabels) {
            details.append(locationIcon('Southeast Asia', true));
            shown.push('Southeast Asia');
        } else {
            appendIcon(details, 'x-flag', document.getElementById('preview-flag').content.cloneNode(true), 'country');
        }
    }
    if (settings.showDevices !== false) {
        appendIcon(details, 'x-device', deviceIcon('Switzerland App Store'), 'device');
    }
    // The live badge only shows a location warning alongside a visible country.
    if (settings.showFlags !== false && settings.showVpnIndicator !== false) {
        appendIcon(details, 'x-vpn', glyph('vpn', 13), 'location warning');
    }
    badge.replaceChildren(details);
    const hasContent = settings.showFlags !== false || settings.showDevices !== false;
    if (hasContent) {
        if (settings.showCaptureButton !== false) {
            appendIcon(badge, 'x-sep');
            appendIcon(badge, 'x-capture-btn', glyph('share', 14), 'share');
        }
        if (settings.showInfoIcon !== false) {
            if (settings.showCaptureButton === false) appendIcon(badge, 'x-sep');
            appendIcon(badge, 'x-hover-hint', glyph('info', 14), 'info');
        }
    }
    applyBadgeAppearance(badge, settings);
    badge.hidden = !hasContent;
    elements.badgePreviewExample.hidden = false;
    elements.badgePreviewDescription.textContent = hasContent
        ? 'Example account with a location warning.'
        : 'Enable country flags or device icons to show a badge.';
    const size = normalizeBadgeSize(settings.badgeSize);
    elements.badgePreviewExample.setAttribute('aria-label', hasContent
        ? `${size} badge, background ${settings.showBadgeBackground !== false ? 'on' : 'off'}: ${shown.join(', ')}.`
        : 'No badge. Country flags and device icons are disabled.');
}

function handleMessage(message) {
    if (!profileClient.accept(message) && message?.type === MESSAGE_TYPES.THEME_UPDATED && typeof message.payload === 'string') {
        applyTheme(message.payload);
    }
}

/** The client has already reconciled revisions. Apply all ten lists in one editor pass. */
function applyProfileSnapshot(snapshot, state) {
    currentSettings = snapshot.settings;
    settingsLoaded = true;
    applySettingsToInputs();
    blocking.view?.updateProfile(snapshot, state);
    void blocking.refresh();
    if (!blocking.loading) document.getElementById('blocking-editor').removeAttribute('aria-busy');
    for (const [id] of TOGGLES) document.getElementById(id).disabled = false;
    elements.optBadgeSize.disabled = false;
    // A reload must reopen the profile selected here, preserving this page's account.
    const url = new URL(window.location.href);
    if (state.accountId) url.searchParams.set('accountId', state.accountId);
    else url.searchParams.delete('accountId');
    url.searchParams.set('profileId', state.profileId);
    window.history.replaceState({}, document.title, url);
    applyPendingReleaseNavigation();
}

function mountBlockingEditor({ mountBlockingSettings }, host) {
    const callbacks = Object.fromEntries(LISTS.map(source => [
        source.callback, (action, value) => mutateList(source, action, value)
    ]));
    const { snapshot } = profileClient.state;
    const editor = mountBlockingSettings(host, {
        profileClient, ...snapshot.filters, settings: snapshot.settings,
        stateRevisions: { [MESSAGE_TYPES.SETTINGS_UPDATED]: snapshot.revision },
        ...callbacks, onSettingsChange: saveSettings
    });
    host.querySelector('.xp-g-heading').append(profilePicker.element);
    return editor;
}

async function loadConfiguration() {
    const request = ++configurationRequest;
    const host = document.getElementById('blocking-editor');
    if (!blocking.view) {
        host.textContent = 'Loading your filters...';
        host.setAttribute('aria-busy', 'true');
    }
    try {
        const context = profileClient.state.ready
            ? { accountId: profileClient.state.accountId, profileId: profileClient.state.profileId }
            : await resolveActiveProfileContext(browserAPI);
        const response = await profileClient.initialize(context);
        if (request !== configurationRequest) return false;
        if (response?.success === false || !profileClient.state.ready) throw new Error('Incomplete settings snapshot');
        void blocking.refresh();
        return true;
    } catch (error) {
        if (request !== configurationRequest) return false;
        console.error('Failed to load settings:', error);
        if (!blocking.view) {
            const message = document.createElement('p');
            message.textContent = 'Your filters could not be loaded. Nothing has been changed.';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'btn btn-secondary';
            retry.textContent = 'Try again';
            retry.addEventListener('click', () => { void loadConfiguration(); });
            host.replaceChildren(message, retry);
        }
        showSaveStatus('Could not load all settings. Please try again.', true);
        return false;
    } finally {
        if (request === configurationRequest) {
            if (!blocking.loading) host.removeAttribute('aria-busy');
            for (const [id] of TOGGLES) document.getElementById(id).disabled = !settingsLoaded;
            elements.optBadgeSize.disabled = !settingsLoaded;
            applyPendingReleaseNavigation();
        }
    }
}

async function mutateList(source, action, value) {
    return profileClient.send({ type: source.set, payload: { action, [source.valueKey]: value } });
}

async function saveSettings(newSettings) {
    const generation = profileClient.state.generation;
    try {
        const response = await profileClient.send({ type: MESSAGE_TYPES.SET_SETTINGS, payload: newSettings });
        if (response?.code === 'CANCELLED') return { success: false };
        if (!response?.success || !response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
            throw new Error('Save failed');
        }
        showSaveStatus();
        return response;
    } catch (error) {
        if (generation !== profileClient.state.generation) return { success: false };
        console.error('Failed to save settings:', error);
        applySettingsToInputs();
        showSaveStatus('Could not save settings. Please try again.', true);
        return { success: false };
    }
}

function showSaveStatus(message = 'Settings saved', error = false) {
    const status = elements.saveStatus;
    clearTimeout(saveStatusTimeout);
    status.textContent = message;
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.classList.toggle('save-error', error);
    status.classList.add('visible');
    saveStatusTimeout = setTimeout(() => status.classList.remove('visible'), error ? 6000 : 2000);
}

async function watchCloudStats() {
    const showTotal = value => {
        const total = value?.data?.totalEntries;
        if (typeof total === 'number') elements.cloudTotalEntries.textContent = total.toLocaleString();
    };
    const onChanged = (changes, area) => {
        if (area !== 'local') return;
        showTotal(changes?.[STORAGE_KEYS.CLOUD_SERVER_STATS]?.newValue);
        if (changes?.[STORAGE_KEYS.THEME]?.newValue) applyTheme(changes[STORAGE_KEYS.THEME].newValue);
        if (changes?.[STORAGE_KEYS.CLOUD_CACHE_ENABLED]) {
            void loadCloudCacheStatus(changes[STORAGE_KEYS.CLOUD_CACHE_ENABLED].newValue);
        }
    };
    try {
        browserAPI.storage.onChanged.addListener(onChanged);
        window.addEventListener('beforeunload', () => browserAPI.storage.onChanged.removeListener(onChanged));
        const initial = await browserAPI.storage.local.get(STORAGE_KEYS.CLOUD_SERVER_STATS);
        showTotal(initial?.[STORAGE_KEYS.CLOUD_SERVER_STATS]);
    } catch (error) {
        console.debug('Could not read cached cloud statistics:', error);
    }
}

function setupEventListeners() {
    // The setup guide edits the profile shown here, like the popup's own link.
    document.getElementById('link-guide-settings')?.addEventListener('click', event => {
        event.preventDefault();
        void browserAPI.tabs.create({ url: guideUrl(browserAPI, profileClient.state) });
    });
    for (const button of document.querySelectorAll('[data-copy-address]')) {
        button.addEventListener('click', async () => {
            if (button.disabled) return;
            const address = document.getElementById(button.dataset.copyAddress);
            if (!address) return;
            button.disabled = true;
            try {
                // Keep the write in the click gesture. No wallet connection or request.
                await navigator.clipboard.writeText(address.textContent.trim());
                showSaveStatus(`${button.dataset.copyLabel} address copied. Check the network before sending.`);
            } catch {
                // The full address remains selectable when clipboard access is unavailable.
                const selection = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(address);
                selection?.removeAllRanges();
                selection?.addRange(range);
                showSaveStatus('Could not copy automatically. Select the address and copy it manually.', true);
            } finally {
                button.disabled = false;
            }
        });
    }

    for (const [id, key] of TOGGLES) {
        const input = document.getElementById(id);
        input.addEventListener('change', async () => {
            if (!settingsLoaded) return;
            input.disabled = true;
            const value = key === 'hovercardTrigger' ? (input.checked ? 'click' : 'hover') : input.checked;
            renderBadgePreview({ ...currentSettings, [key]: value });
            await saveSettings({ [key]: value });
            input.disabled = false;
        });
    }
    elements.optBadgeSize.addEventListener('change', async () => {
        if (!settingsLoaded || !BADGE_SIZES.includes(elements.optBadgeSize.value)) return;
        const badgeSize = elements.optBadgeSize.value;
        elements.optBadgeSize.disabled = true;
        renderBadgePreview({ ...currentSettings, badgeSize });
        await saveSettings({ badgeSize });
        elements.optBadgeSize.disabled = false;
    });

    elements.btnClearCache.addEventListener('click', async () => {
        if (!confirm('Clear the local account cache? Your settings and filters will be kept. Account details will be fetched again as needed.')) return;
        elements.btnClearCache.disabled = true;
        try {
            const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.SET_CACHE, payload: { action: 'clear' } });
            if (!response?.success) throw new Error('Clear failed');
            await Promise.all([loadCacheStats(), loadStatistics()]);
            showSaveStatus('Local cache cleared');
        } catch (error) {
            showSaveStatus('Could not clear the local cache. Please try again.', true);
        } finally {
            elements.btnClearCache.disabled = false;
        }
    });
    elements.btnExportCache.addEventListener('click', exportBackup);
    elements.btnImportData.addEventListener('click', () => elements.importFileInput.click());
    elements.importFileInput.addEventListener('change', async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        elements.btnImportData.disabled = true;
        try { await handleImportFile(file); }
        finally {
            elements.importFileInput.value = '';
            elements.btnImportData.disabled = false;
        }
    });
}

async function checkWhatsNew() {
    const banner = document.getElementById('whats-new-banner');
    const closeBtn = document.getElementById('whats-new-close');

    if (!banner) return;

    // Check URL parameter
    const urlParams = new URLSearchParams(window.location.search);
    const showWhatsNew = urlParams.get('whats-new') === 'true';
    const showWelcome = urlParams.get('welcome') === 'true';
    if (showWelcome) document.getElementById('release-heading').textContent = 'Welcome to X-Posed';

    // Also check storage flag
    let storageShowWhatsNew = false;
    try {
        const result = await browserAPI.storage.local.get(STORAGE_KEYS.WHATS_NEW_SEEN);
        storageShowWhatsNew = result[STORAGE_KEYS.WHATS_NEW_SEEN] === false;
    } catch (e) {
        console.debug('Could not check whats-new storage flag');
    }

    if (showWelcome || showWhatsNew || storageShowWhatsNew) {
        banner.style.display = 'block';

        // Scroll to top to show banner
        window.scrollTo({ top: 0, behavior: 'smooth' });

        // Setup close button
        if (closeBtn) {
            closeBtn.addEventListener('click', async () => {
                banner.style.display = 'none';
                document.querySelector('.options-header h1')?.focus({ preventScroll: true });

                // Mark as seen
                try {
                    await browserAPI.storage.local.set({
                        [STORAGE_KEYS.WHATS_NEW_SEEN]: true
                    });
                } catch (e) {
                    console.debug('Could not save whats-new seen flag');
                }

                // Read the current URL after the async write, preserving any
                // settings shortcut or history navigation that happened meanwhile.
                const newUrl = new URL(window.location.href);
                newUrl.searchParams.delete('whats-new');
                newUrl.searchParams.delete('welcome');
                window.history.replaceState({}, document.title, newUrl);
            });
        }
    }
}

async function loadCacheStats() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CACHE_SUMMARY });

        if (response?.success) {
            elements.cacheSize.textContent = response.size || 0;
        }
    } catch (error) {
        console.error('Failed to load cache stats:', error);
        elements.cacheSize.textContent = '-';
    }
}

/**
 * Load and apply theme
 */
async function loadTheme() {
    try {
        const response = await browserAPI.runtime.sendMessage({
            type: MESSAGE_TYPES.GET_THEME
        });

        if (response?.theme) {
            applyTheme(response.theme);
        }
    } catch (error) {
        console.error('Failed to load theme:', error);
    }
}

/**
 * Apply theme to the options page documentElement via data-x-theme.
 * Only two themes are supported now (light + dark); legacy "dim" maps to dark.
 */
function applyTheme(theme) {
    document.documentElement.setAttribute('data-x-theme', theme === 'light' ? 'light' : 'dark');
}

async function loadRateLimitStatus() {
    try {
        const response = await browserAPI.runtime.sendMessage({
            type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS
        });

        if (typeof response?.isRateLimited === 'boolean') {
            updateRateLimitBanner(response);
        }
    } catch (error) {
        console.debug('Failed to load rate limit status:', error);
    }
}

/**
 * Update rate limit banner UI
 */
function updateRateLimitBanner(status) {
    const banner = elements.rateLimitBanner;
    const timeEl = elements.rateLimitTime;

    if (!banner) return;

    if (status.isRateLimited) {
        banner.style.display = 'flex';
        banner.className = 'rate-limit-banner rate-limited';
        banner.querySelector('.rate-limit-icon').replaceChildren(dialogIcon('warn', 18));
        banner.querySelector('.rate-limit-title').textContent = 'Rate Limited';

        if (timeEl) timeEl.textContent = 'Waiting for X to allow requests again';
        if (timeEl && status.resetTime) {
            const resetDate = new Date(status.resetTime);
            const now = new Date();
            const diffMs = resetDate - now;

            if (diffMs > 0) {
                const minutes = Math.ceil(diffMs / 60000);
                timeEl.textContent = `Resets in ~${minutes} minute${minutes !== 1 ? 's' : ''}`;
            } else {
                timeEl.textContent = 'Resetting soon...';
            }
        }
    } else {
        // Show OK status
        banner.style.display = 'flex';
        banner.className = 'rate-limit-banner rate-ok';
        banner.querySelector('.rate-limit-icon').replaceChildren(dialogIcon('check', 18));
        banner.querySelector('.rate-limit-title').textContent = 'API Status: OK';
        if (timeEl) {
            timeEl.textContent = 'No rate limits active';
        }
    }
}

/**
 * Start periodic rate limit status monitoring
 */
function startRateLimitMonitor() {
    // Update every 10 seconds
    rateLimitMonitorInterval = setInterval(loadRateLimitStatus, TIMING.RATE_LIMIT_CHECK_MS);

    // Cleanup on page unload
    window.addEventListener('beforeunload', () => {
        if (rateLimitMonitorInterval) {
            clearInterval(rateLimitMonitorInterval);
        }
    });
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize);
} else {
    initialize();
}
