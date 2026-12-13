/** Graphite filtering dialog. All changes use the existing revisioned storage API. */
import { CSS_CLASSES, MESSAGE_TYPES, normalizeAccountId } from '../shared/constants.js';
import { createElement, describeTagRisk } from '../shared/utils.js';
import { normalizeLinkRule, normalizeDomain, normalizeExactUrl, findBlockedDomain, DOMAIN_LIMITS } from '../shared/domain-utils.js';
import { createSnapshotTracker } from '../shared/state-sync.js';
import { createBlockingModeControl } from '../shared/blocking-mode-control.js';
import { getIncludedRegionCountries } from '../shared/region-membership.js';
import {
    SOURCES, COUNT_SOURCE, FILTERS, CHOICES, LOCATION_KINDS, ACCOUNT_RULES, CATALOGS,
    countValueText, filterTotal, filterValues, filterLabel, sourceFor, metricFor
} from './filter-catalog.js';
import { el, button, iconButton, locationIcon } from './dialog-elements.js';
import { renderRegions } from './region-editor.js';
import { renderAccounts } from './account-editor.js';
import { renderBehavior } from './behavior-editor.js';
import { dialogIcon as glyph } from './dialog-icons.js';
import { createProfilePicker } from '../shared/profile-picker.js';

let activeDialog = null;

export function syncModalProfile(snapshot, state) {
    activeDialog?.updateProfile(snapshot, state);
}

/** Open the on-X dialog, keeping only one modal instance active. */
export function showModal(config = {}) {
    activeDialog?.close();
    activeDialog = createBlockingSurface(config);
}

/** Dispose the on-page dialog without returning focus during content teardown. */
export function closeModal({ restoreFocus = false } = {}) {
    activeDialog?.close({ restoreFocus });
}

/** Mount the same filtering controls in the full settings page. */
export function mountBlockingSettings(container, config = {}) {
    const surface = createBlockingSurface(config, container);
    return {
        updateList: surface.updateList,
        updateSettings: surface.updateSettings,
        updateProfile: surface.updateProfile,
        navigate: surface.navigate,
        destroy: surface.close
    };
}

/** Each surface owns its drafts, pending writes and snapshot tracker. */
function createBlockingSurface(config, container = null) {
    const embedded = container !== null;
    const opener = document.activeElement;
    const sets = Object.fromEntries(SOURCES.map(source => [source.key, new Set(config[source.field] || [])]));
    const snapshots = createSnapshotTracker(config.stateRevisions);
    let profileGeneration = 0;
    let profileKey = JSON.stringify([config.profileClient?.state.accountId, config.profileClient?.state.profileId]);
    let settings = { ...config.settings };
    let closed = false;
    let statusText = 'Changes save automatically';
    let statusError = false;
    let deferredFocusId = '';
    const pending = new Set();
    const drafts = Object.create(null);
    const expandedRegions = new Set();
    const regionQueries = Object.create(null);
    const view = { tab: 'add', editor: null, query: '', source: 'all', catalogQuery: '', selectedOnly: false, userQuery: '', linkMode: 'auto', clearKind: null };

    const overlay = embedded ? null : el('div', `${CSS_CLASSES.MODAL_OVERLAY} xp-graphite-overlay`);
    const modal = createElement('div', {
        className: `${CSS_CLASSES.MODAL} xp-graphite${embedded ? ' xp-graphite-embedded' : ''}`,
        role: embedded ? 'region' : 'dialog',
        ...(!embedded ? { 'aria-modal': 'true' } : {}),
        'aria-labelledby': 'x-blocker-title'
    });
    const findById = id => [...modal.querySelectorAll('[id]')].find(node => node.id === id);
    const header = el('header', 'xp-g-header');
    const heading = el('div', 'xp-g-heading');
    const title = el('h2', 'xp-g-title');
    title.id = 'x-blocker-title';
    title.tabIndex = -1;
    title.append(glyph('shield', 24), document.createTextNode('Blocking'));
    heading.append(title, el('p', 'xp-g-subtitle', 'Choose what appears in your feed.'));
    const profilePicker = !embedded && config.profileClient ? createProfilePicker({ client: config.profileClient, manage: false }) : null;
    if (profilePicker) heading.append(profilePicker.element);
    const mode = createBlockingModeControl({ id: 'x-modal-blocking-mode', settings,
        revision: config.stateRevisions?.[MESSAGE_TYPES.SETTINGS_UPDATED], onChange: changeSettings });
    header.append(heading, mode.element);
    if (!embedded) {
        const closeButton = iconButton('Close blocking settings', 'close', close);
        closeButton.id = 'x-graphite-close';
        header.append(closeButton);
    }
    const tabs = createElement('div', { className: 'xp-g-tabs', role: 'tablist', 'aria-label': 'Blocking settings' });
    const body = createElement('div', { className: 'xp-g-body', id: 'x-graphite-panel', role: 'tabpanel', tabindex: '0' });
    const status = createElement('p', { className: 'xp-g-status', role: 'status', 'aria-live': 'polite' });
    const footer = el('footer', 'xp-g-footer');
    const footerActions = el('div', 'xp-g-footer-actions');
    if (!embedded && config.onOpenSettings) {footerActions.append(button('Open full settings', async () => {
        try {
            const response = await config.onOpenSettings();
            if (!response?.success) throw new Error('Could not open settings');
        } catch { setStatus('Couldn’t open settings. Please try again.', true); }
    }, 'xp-g-button ghost'));}
    if (!embedded) footerActions.append(button('Done', close, 'xp-g-button primary'));
    footer.append(status);
    if (!embedded) footer.append(footerActions);
    modal.append(header, tabs, body, footer);
    overlay?.append(modal);
    const unsubscribeProfile = config.profileClient?.subscribe(state => {
        const loading = state.pending || !state.ready;
        body.inert = tabs.inert = mode.element.inert = loading;
        body.setAttribute('aria-busy', loading ? 'true' : 'false');
    });

    function setStatus(text, error = false) {
        if (closed) return;
        statusText = text;
        statusError = error;
        status.textContent = text;
        status.classList.toggle('error', error);
    }

    function close({ restoreFocus = true } = {}) {
        if (closed) return;
        closed = true;
        unsubscribeProfile?.();
        profilePicker?.dispose();
        if (!embedded) document.removeEventListener('keydown', handleKeydown, true);
        if (embedded) { modal.remove(); return; }
        overlay.remove();
        if (activeDialog?.overlay === overlay) activeDialog = null;
        const target = opener?.isConnected ? opener : (opener?.id ? document.getElementById(opener.id) : null);
        if (restoreFocus) target?.focus({ preventScroll: true });
    }

    function handleKeydown(event) {
        if (event.key === 'Escape') {
            // The profile menu owns the first Escape; keep its containing dialog open.
            if (modal.querySelector('.xp-profile-select[aria-expanded="true"]')) return;
            event.preventDefault();
            event.stopPropagation();
            if (view.editor) navigate(view.tab); else close();
        } else if (event.key === 'Tab') {
            const items = [...modal.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex="0"]')]
                .filter(item => !item.matches(':disabled') && item.tabIndex >= 0 && item.getClientRects().length
                    && (item.type !== 'radio' || item.checked));
            const first = items[0];
            const last = items[items.length - 1];
            if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
                event.preventDefault(); last?.focus();
            } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
                event.preventDefault(); first?.focus();
            }
        }
    }

    // A pending write renders its final state in finally. A matching broadcast can
    // update the model now without rebuilding the open catalog a second time.
    function updateList(kind, values, revision) {
        const source = sourceFor(kind);
        if (closed || !source || !Array.isArray(values) || !snapshots.accept(source.update, revision)) return;
        sets[kind] = new Set(values);
        if (!pending.size) render();
    }

    function updateSettings(next, revision) {
        if (closed || !next || !snapshots.accept(MESSAGE_TYPES.SETTINGS_UPDATED, revision)) return;
        settings = { ...next };
        mode.update(settings, revision);
        if (!pending.size) render();
    }

    function updateProfile(snapshot, state = {}) {
        if (closed || !snapshot?.settings || !snapshot.filters) return;
        const nextKey = JSON.stringify([state.accountId, state.profileId]);
        if (nextKey !== profileKey) {
            profileKey = nextKey;
            profileGeneration++;
            snapshots.reset();
            pending.clear();
            for (const key of Object.keys(drafts)) delete drafts[key];
            expandedRegions.clear();
            for (const key of Object.keys(regionQueries)) delete regionQueries[key];
            view.editor = null;
            view.clearKind = null;
            view.query = view.catalogQuery = view.userQuery = '';
            deferredFocusId = '';
            statusText = 'Changes save automatically';
            statusError = false;
            mode.reset(snapshot.settings, snapshot.revision);
        }
        settings = { ...snapshot.settings };
        for (const source of SOURCES) {
            sets[source.key] = new Set(snapshot.filters[source.field] || []);
            snapshots.accept(source.update, snapshot.revision);
        }
        snapshots.accept(MESSAGE_TYPES.SETTINGS_UPDATED, snapshot.revision);
        mode.update(settings, snapshot.revision);
        if (!pending.size) render();
    }

    async function changeSettings(patch) {
        const generation = profileGeneration;
        const key = 'settings';
        if (pending.has(key) || closed) return { success: false };
        pending.add(key);
        setStatus('Saving…');
        render();
        let response;
        try {
            response = await config.onSettingsChange?.(patch);
            if (closed || generation !== profileGeneration) return { success: false, code: 'CANCELLED' };
            if (!response?.success || !response.data) throw new Error('Save failed');
            updateSettings(response.data, response.revision);
            if (Array.isArray(response.blockedRegions)) updateList('regions', response.blockedRegions, response.regionsRevision);
            setStatus('Changes saved');
        } catch {
            if (closed || generation !== profileGeneration) return { success: false, code: 'CANCELLED' };
            response = { success: false };
            setStatus('Couldn’t save this change. Please try again.', true);
        } finally {
            if (generation === profileGeneration) { pending.delete(key); render(); }
        }
        return response;
    }

    async function mutate(kind, action, value, onSuccess) {
        const generation = profileGeneration;
        const source = sourceFor(kind);
        const key = `${kind}:${value}`;
        if (closed || pending.has(key) || pending.has(`${kind}:undefined`)) return;
        pending.add(key);
        setStatus('Saving…');
        render();
        try {
            const response = await config[source.callback]?.(action, value);
            if (closed || generation !== profileGeneration) return;
            if (!response?.success || !Array.isArray(response.data)) throw new Error('Save failed');
            updateList(kind, response.data, response.revision);
            onSuccess?.();
            setStatus('Changes saved');
        } catch {
            if (generation === profileGeneration) setStatus('Couldn’t save this change. Your previous filters are unchanged. Please try again.', true);
        }
        finally { if (generation === profileGeneration) { pending.delete(key); render(); } }
    }

    function navigate(tab, editor = null) {
        if (closed || !['add', 'saved', 'allowed', 'behavior'].includes(tab)) return;
        // Account rules used to have their own editor; older links open the Accounts page.
        if (editor === COUNT_SOURCE.key) editor = COUNT_SOURCE.group;
        if (editor && !CHOICES.some(source => source.key === editor)) return;
        deferredFocusId = '';
        const previousEditor = view.editor;
        view.tab = tab;
        view.editor = editor;
        view.clearKind = null;
        view.catalogQuery = '';
        view.selectedOnly = false;
        render(false);
        body.scrollTop = 0;
        const previousSource = tab === 'add' && !editor && previousEditor ? findById(`x-g-source-${previousEditor}`) : null;
        const target = previousSource || body.querySelector('input, select, .xp-g-source, #x-g-editor-title') || body;
        if (!embedded || modal.getClientRects().length) target.focus({ preventScroll: true });
    }

    const sourceLabel = (kind, value) => filterLabel(kind, value, settings);

    function countryActionChooser(country, label) {
        const select = createElement('select', {
            id: 'x-g-country-action-' + encodeURIComponent(country),
            className: 'xp-g-select xp-g-country-action',
            'aria-label': 'Action for ' + label
        });
        const fallback = settings.highlightBlockedTweets ? 'Highlight' : 'Hide';
        for (const [value, text] of [['default', 'Default · ' + fallback], ['hide', 'Hide'], ['highlight', 'Highlight']]) {
            const option = el('option', '', text);
            option.value = value;
            select.append(option);
        }
        select.value = settings.countryActions?.[country] || 'default';
        select.disabled = pending.has('settings') || pending.has('countries:' + country) || pending.has('countries:undefined');
        select.addEventListener('change', () => changeSettings({ countryAction: { country, mode: select.value } }));
        return select;
    }

    function makeRow(source, value) {
        if (source.key === COUNT_SOURCE.key) return makeCountRow(value);
        const row = el('div', 'xp-g-row');
        const label = source.key === 'links' ? (value.includes('://') ? 'Exact URL' : 'Domain') : source.label;
        const kind = el('span', 'xp-g-kind', label);
        const content = el('span', `xp-g-value${source.key === 'links' ? ' mono' : ''}`);
        content.append(locationIcon(source.key, value) || glyph(source.icon, 18));
        const text = el('span', '', sourceLabel(source.key, value));
        const notes = [];
        if (source.key === 'regions') {
            row.classList.add('xp-g-region-saved-row');
            const included = getIncludedRegionCountries(value, settings.regionCountrySelections);
            notes.push(included.length ? `X label + ${included.length} ${included.length === 1 ? 'country' : 'countries'}` : 'X label only');
        }
        if (LOCATION_KINDS.has(source.key) && settings.locationFiltersVerifiedOnly === true) notes.push('Verified accounts only');
        if (notes.length) text.append(el('small', '', notes.join(' · ')));
        content.append(text);
        const remove = iconButton(`Remove ${label}: ${sourceLabel(source.key, value)}`, 'close', () => mutate(source.key, 'remove', value));
        remove.id = `x-g-remove-${source.key}-${encodeURIComponent(value)}`;
        remove.disabled = pending.has(`${source.key}:${value}`) || pending.has(`${source.key}:undefined`);
        if (source.key === 'countries') {
            row.classList.add('xp-g-country-saved-row');
            const actions = el('div', 'xp-g-row-actions');
            actions.append(countryActionChooser(value, sourceLabel(source.key, value)), remove);
            row.append(kind, content, actions);
        } else if (source.key === 'regions') {
            const actions = el('div', 'xp-g-row-actions');
            const edit = button('Edit', () => {
                expandedRegions.add(value);
                navigate('add', 'regions');
                findById(`x-g-region-expand-${encodeURIComponent(value)}`)?.focus({ preventScroll: true });
                findById(`x-g-region-${encodeURIComponent(value)}`)?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
            }, 'xp-g-button ghost');
            edit.id = `x-g-edit-region-${encodeURIComponent(value)}`;
            edit.setAttribute('aria-label', `Edit ${sourceLabel(source.key, value)} region filter`);
            actions.append(edit, remove);
            row.append(kind, content, actions);
        } else row.append(kind, content, remove);
        return row;
    }

    function makeCountRow(key) {
        const metric = metricFor(key);
        const row = el('div', 'xp-g-row xp-g-count-row');
        row.dataset.countKey = key;
        const value = el('span', 'xp-g-value');
        const text = el('span', '', countValueText(key, settings[key]));
        if (metric.requiresProfile && settings.profileEnrichment === false) text.append(el('small', '', 'Inactive: profile details disabled'));
        value.append(glyph(ACCOUNT_RULES[key].icon, 18), text);
        const actions = el('div', 'xp-g-row-actions');
        const edit = button('Edit', () => {
            delete drafts[key];
            navigate('add', COUNT_SOURCE.group);
            const rule = findById(`x-g-rule-${key}`)?.closest('.xp-g-rule');
            (findById(`x-g-rule-value-${key}`) || findById(`x-g-rule-${key}`))?.focus({ preventScroll: true });
            rule?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        }, 'xp-g-button ghost');
        edit.id = `x-g-edit-${key}`;
        edit.setAttribute('aria-label', `Edit ${metric.label.toLowerCase()} filter`);
        const remove = iconButton(`Remove ${metric.label.toLowerCase()} filter`, 'close', async () => {
            const response = await changeSettings({ [key]: 0 });
            if (response.success) { delete drafts[key]; render(); }
        });
        remove.id = `x-g-remove-${key}`;
        edit.disabled = remove.disabled = pending.has('settings');
        actions.append(edit, remove);
        row.append(el('span', 'xp-g-kind', metric.label), value, actions);
        return row;
    }

    function search(id, placeholder, value, onInput) {
        const wrap = el('div', 'xp-g-search');
        const input = createElement('input', { id, type: 'search', placeholder, 'aria-label': placeholder, autocomplete: 'off' });
        input.value = value;
        input.addEventListener('input', event => { onInput(input.value); if (!event.isComposing) render(); });
        input.addEventListener('compositionend', () => { onInput(input.value); render(); });
        wrap.append(input);
        return wrap;
    }

    function empty(titleText, hint, actionText, action) {
        const result = el('div', 'xp-g-empty');
        result.append(glyph('shield', 28), el('h3', '', titleText), el('p', '', hint));
        if (action) result.append(button(actionText, action, 'xp-g-button primary'));
        return result;
    }

    function renderLibrary() {
        const container = el('div');
        const heading = el('div', 'xp-g-section-heading xp-g-library-heading');
        const headingText = el('div');
        headingText.append(el('h3', '', 'Saved filters'), el('p', '', 'Review and manage the filters you have added.'));
        const add = button('Add filter', () => navigate('add'), 'xp-g-button primary');
        add.prepend(glyph('plus', 16));
        heading.append(headingText, add);
        const toolbar = el('div', 'xp-g-toolbar');
        const sourceFilter = createElement('select', { className: 'xp-g-select', id: 'x-g-source', 'aria-label': 'Filter by source' });
        for (const [value, titleText] of [['all', 'All sources'], ...CHOICES.map(source => [source.key, source.title])]) {
            const option = el('option', '', titleText); option.value = value; sourceFilter.append(option);
        }
        sourceFilter.value = view.source;
        sourceFilter.addEventListener('change', () => { view.source = sourceFilter.value; render(); });
        toolbar.append(search('x-g-search', 'Search saved filters', view.query, value => { view.query = value; }), sourceFilter);
        const list = el('div', 'xp-g-list');
        const query = view.query.trim().toLocaleLowerCase();
        let shown = 0;
        for (const source of FILTERS) {
            if (view.source !== 'all' && view.source !== (source.group ?? source.key)) continue;
            const rows = filterValues(source, sets, settings).map(value => ({ value, label: sourceLabel(source.key, value) }));
            rows.sort((a, b) => a.label.localeCompare(b.label));
            for (const { value, label } of rows) {
                const rawCount = source.key === COUNT_SOURCE.key ? settings[value] : '';
                if (query && !`${source.title} ${label} ${value} ${rawCount}`.toLocaleLowerCase().includes(query)) continue;
                list.append(makeRow(source, value)); shown++;
            }
        }
        const total = filterTotal(sets, settings);
        container.append(heading, toolbar, el('p', 'xp-g-summary', `${shown} ${shown === 1 ? 'filter' : 'filters'}${shown !== total ? ` of ${total} saved` : ' saved'}`), list);
        if (!shown) {container.append(total ? empty('No matching filters', 'Try another search or choose a different source.', 'Clear search', () => { view.query = ''; view.source = 'all'; render(); })
            : empty('No filters yet', 'Choose a country, a word, a link or another filter to get started.', 'Add your first filter', () => navigate('add')));}
        return container;
    }

    function renderChooser() {
        const container = el('div');
        const heading = el('div', 'xp-g-section-heading');
        heading.append(el('h3', '', 'Add a filter'), el('p', '', 'Choose what to match. Use Hide or Highlight above to decide what happens.'));
        const grid = el('div', 'xp-g-source-grid');
        for (const source of CHOICES) {
            const choice = button('', () => navigate('add', source.key), 'xp-g-source');
            choice.id = `x-g-source-${source.key}`;
            const text = el('div'); text.append(el('strong', '', source.title), el('p', '', source.hint));
            const tail = el('span', 'xp-g-source-tail');
            const count = filterTotal(sets, settings, source);
            if (count) {
                const badge = el('span', 'xp-g-source-count', String(count));
                badge.setAttribute('aria-label', `${count} saved`);
                tail.append(badge);
            }
            tail.append(glyph('chevronRight', 16));
            choice.append(glyph(source.icon, 22), text, tail);
            grid.append(choice);
        }
        container.append(heading, grid);
        return container;
    }

    function renderCatalog(kind) {
        if (kind === 'regions') {
            return renderRegions({
                regions: sets.regions, settings, pending, expandedRegions, regionQueries, view,
                changeSettings, mutate, search, empty, verifiedScopeNote, render
            });
        }
        const container = el('div');
        const source = sourceFor(kind);
        const toolbar = el('div', 'xp-g-catalog-tools');
        const segmented = el('div', 'xp-g-segmented');
        for (const [selected, text] of [[false, 'All'], [true, `Selected (${sets[kind].size})`]]) {
            const choice = button(text, () => { view.selectedOnly = selected; render(); });
            choice.id = `x-g-catalog-${selected ? 'selected' : 'all'}`;
            choice.setAttribute('aria-pressed', String(view.selectedOnly === selected));
            segmented.append(choice);
        }
        toolbar.append(search('x-g-catalog-search', `Search ${source.title.toLowerCase()}`, view.catalogQuery, value => { view.catalogQuery = value; }), segmented);
        const query = view.catalogQuery.trim().toLocaleLowerCase();
        const catalog = [...CATALOGS[kind]];
        for (const value of sets[kind]) if (!catalog.some(item => item.value === value)) catalog.push({ value, label: sourceLabel(kind, value) });
        const shown = catalog.filter(item => (!view.selectedOnly || sets[kind].has(item.value)) && `${item.label} ${item.value}`.toLocaleLowerCase().includes(query));
        container.append(el('p', 'xp-g-help', kind === 'languages' ? 'Uses the language X detects for the post, not the author’s country. Unknown languages are not filtered.'
            : kind === 'pcf' ? 'Uses X’s account labels and rendered grey verification badge, not words in a bio.' : 'Select a country to use the default action or choose Hide or Highlight. Your choice takes priority over region filters. Other filters still apply.'));
        if (LOCATION_KINDS.has(kind)) container.append(...verifiedScopeNote());
        container.append(toolbar, el('p', 'xp-g-catalog-summary', `${sets[kind].size} selected · ${shown.length} shown`));
        const list = el('div', 'xp-g-list');
        for (const item of shown) {
            const label = el('label', 'xp-g-catalog-row');
            const checked = sets[kind].has(item.value);
            label.dataset.selected = String(checked);
            const icon = locationIcon(kind, item.value);
            if (icon) label.append(icon);
            label.append(el('span', '', item.label));
            const input = createElement('input', { type: 'checkbox', id: `x-g-choice-${kind}-${encodeURIComponent(item.value)}` });
            input.checked = checked;
            input.disabled = pending.has(`${kind}:${item.value}`) || pending.has(`${kind}:undefined`);
            input.addEventListener('change', () => mutate(kind, input.checked ? 'add' : 'remove', item.value));
            if (kind === 'countries' && checked) {
                // Keep two independently labelled controls. A select inside the checkbox label
                // would also toggle country membership in some browsers.
                const row = el('div', 'xp-g-catalog-row xp-g-country-row');
                row.dataset.selected = 'true';
                label.className = 'xp-g-country-name';
                label.htmlFor = input.id;
                row.append(label, countryActionChooser(item.value, item.label), input);
                list.append(row);
            } else {
                label.append(input);
                list.append(label);
            }
        }
        container.append(list);
        if (!shown.length) container.append(empty(view.selectedOnly && !sets[kind].size ? 'Nothing selected yet' : 'No matches', 'Your other selections are still saved.', 'Show all', () => { view.catalogQuery = ''; view.selectedOnly = false; render(); }));
        return container;
    }

    function settingCheckbox(key, text, help) {
        const label = el('label', 'xp-g-check');
        const input = createElement('input', { type: 'checkbox', id: `x-g-setting-${key}` });
        input.checked = settings[key] === true;
        input.disabled = pending.has('settings');
        input.addEventListener('change', () => changeSettings({ [key]: input.checked }));
        const content = el('span', '', text);
        if (help) content.append(el('small', '', help));
        label.append(input, content);
        return label;
    }

    function settingSwitch(key, titleText, helpText, {
        id = `x-g-setting-${key}`, helpId = `${id}-help`, defaultValue = false, inverted = false
    } = {}) {
        const row = el('div', 'xp-g-setting');
        const text = el('div');
        const label = el('label', '', titleText); label.htmlFor = id;
        const help = el('p', '', helpText); help.id = helpId;
        text.append(label, help);
        const input = createElement('input', {
            id, type: 'checkbox', className: 'xp-g-switch', role: 'switch', 'aria-describedby': helpId
        });
        const value = defaultValue ? settings[key] !== false : settings[key] === true;
        input.checked = inverted ? !value : value;
        input.disabled = pending.has('settings');
        input.addEventListener('change', () => changeSettings({ [key]: inverted ? !input.checked : input.checked }));
        row.append(text, input);
        return row;
    }

    /** Countries and Regions say when Behavior limits them to verified accounts (#92). */
    function verifiedScopeNote() {
        if (settings.locationFiltersVerifiedOnly !== true) return [];
        const note = el('p', 'xp-g-scope-note');
        const icon = glyph('verified', 16);
        icon.setAttribute('aria-hidden', 'true');
        const change = button('Change in Behavior', () => {
            navigate('behavior');
            findById('x-g-behavior-locationFiltersVerifiedOnly')?.focus({ preventScroll: true });
        }, 'xp-g-inline-link');
        change.id = 'x-g-location-scope-change';
        note.append(icon, el('span', '', 'Only accounts with a checkmark are matched.'), change);
        return [note];
    }

    function normalizedDraft(kind) {
        const raw = (drafts[kind] || '').trim();
        if (kind === 'links') {
            if (view.linkMode === 'exact') return normalizeExactUrl(raw);
            const normalized = normalizeLinkRule(raw);
            return view.linkMode === 'domain' && normalized.includes('://') ? '' : normalized;
        }
        if (kind === 'accounts') return normalizeAccountId(raw.replace(/^https:\/\/x\.com\/i\/user\//, ''));
        if (kind === 'allowedUsers') { const username = raw.replace(/^@/, '').toLowerCase(); return /^[a-z0-9_]{1,15}$/.test(username) ? username : ''; }
        return kind === 'tags' ? raw : raw.toLowerCase();
    }

    function renderTextEditor(kind) {
        const source = sourceFor(kind);
        const container = el('div');
        const form = el('form');
        const inputId = `x-g-input-${kind}`;
        const field = el('div', 'xp-g-field');
        const accountHandle = kind === 'allowedUsers';
        const accountId = kind === 'accounts';
        const label = el('label', '', kind === 'links' ? 'Domain or URL' : accountHandle ? 'Account handle' : accountId ? 'User ID or permanent profile link' : source.title);
        label.htmlFor = inputId;
        const input = createElement('input', { id: inputId, type: 'text', className: 'xp-g-input', autocomplete: 'off',
            ...(kind === 'links' ? { maxlength: String(DOMAIN_LIMITS.MAX_INPUT_LENGTH) }
                : accountHandle ? { maxlength: '16' } : {}),
            placeholder: kind === 'links' ? 'youtube.com/xxx' : accountHandle ? '@username' : accountId ? 'https://x.com/i/user/123456789' : kind === 'affiliations' ? 'Organization name or handle' : 'Enter text or emoji' });
        input.value = drafts[kind] || '';
        input.addEventListener('input', event => { drafts[kind] = input.value; if (!event.isComposing) render(); });
        input.addEventListener('compositionend', () => { drafts[kind] = input.value; render(); });
        input.setAttribute('aria-describedby', `${inputId}-help`);
        field.append(label, input);
        const help = el('p', 'xp-g-help', kind === 'links' ? 'A bare domain matches the whole site and subdomains. A URL with a path stays an exact URL.'
            : kind === 'allowedUsers' ? 'These accounts bypass all filters. Your follows and blocks on X stay unchanged.'
                : kind === 'accounts' ? 'Usually, add accounts directly from their hovercards—no need to type an ID. To add one here, paste its numeric User ID or permanent x.com/i/user/ link. Matches survive handle changes, follow Hide or Highlight and respect Always Show. Your follows and blocks on X stay unchanged.'
                    : kind === 'affiliations' ? 'Matches an organization name or handle observed by X-Posed. Some affiliation details appear after opening an account’s hovercard.'
                        : 'Matches text containing this value, case-insensitively. Emoji and punctuation are supported.');
        help.id = `${inputId}-help`;
        form.append(field, help);
        const normalized = normalizedDraft(kind);
        if (kind === 'links') {
            const modes = el('div', 'xp-g-segmented');
            for (const [value, titleText] of [['auto', 'Detect from input'], ['domain', 'Whole site'], ['exact', 'Exact URL']]) {
                const choice = button(titleText, () => { view.linkMode = value; render(); });
                choice.id = `x-g-link-mode-${value}`;
                choice.setAttribute('aria-pressed', String(view.linkMode === value)); modes.append(choice);
            }
            form.append(modes);
            if (normalized) {
                const preview = el('div', 'xp-g-link-preview');
                preview.append(el('strong', '', normalized.includes('://') ? 'Exact URL' : 'Domain · includes subdomains'), el('p', 'mono', normalized));
                form.append(preview);
                const overlap = normalized.includes('://') ? findBlockedDomain([normalizeDomain(normalized)], sets.links) : null;
                if (overlap) form.append(el('p', 'xp-g-notice warning', `The saved domain “${overlap}” still matches the whole site. Adding this URL does not narrow that rule. Remove the domain separately if you only want this URL.`));
            }
            form.append(settingCheckbox('linksMatchLocation', 'Also match URLs in profile location', 'Uses self-written profile location text, not X’s account country.'));
        }
        if (kind === 'bioTags') form.append(settingCheckbox('bioTagsMatchLocation', 'Also match bio filters in profile location', 'Applies to all bio filters. Profile location is self-written text.'));
        if (settings.profileEnrichment === false && ['bioTags', 'links'].includes(kind)) form.append(el('p', 'xp-g-notice warning', 'Profile details are disabled. Enable them in Behavior to use observed bios and links.'));
        const risk = ['tags', 'bioTags'].includes(kind) ? describeTagRisk(drafts[kind]) : null;
        if (risk) form.append(el('p', 'xp-g-notice warning', risk));
        const duplicate = normalized && [...sets[kind]].some(value => kind === 'links' ? value === normalized : value.toLowerCase() === normalized.toLowerCase());
        const invalid = Boolean((drafts[kind] || '').trim() && !normalized);
        if (invalid) {
            input.setAttribute('aria-invalid', 'true');
            form.append(el('p', 'xp-g-notice error', accountHandle ? 'Use 1–15 letters, numbers or underscores, with an optional @.'
                : accountId ? 'Enter a User ID of 1–20 digits without a leading zero, or its exact https://x.com/i/user/ID link. @handles cannot be used here.'
                    : view.linkMode === 'domain' ? 'For a whole-site rule, enter a bare domain such as youtube.com. Choose Exact URL to keep a path.' : 'Enter a valid domain or HTTP(S) URL without spaces or credentials.'));
        }
        if (duplicate) form.append(el('p', 'xp-g-help', 'This filter is already saved.'));
        const actions = el('div', 'xp-g-form-actions');
        const add = button(accountHandle || accountId ? 'Add account' : 'Add filter', () => form.requestSubmit(), 'xp-g-button primary');
        add.disabled = !normalized || Boolean(duplicate) || pending.has(`${kind}:${normalized}`) || pending.has(`${kind}:undefined`);
        actions.append(add); form.append(actions);
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (add.disabled) return;
            const submitted = drafts[kind];
            mutate(kind, 'add', normalized, () => { if (drafts[kind] === submitted) drafts[kind] = ''; });
        });
        container.append(form);
        if (kind !== 'allowedUsers' && sets[kind].size) {
            const existing = el('div', 'xp-g-existing');
            existing.append(el('h4', '', accountId ? 'Saved accounts' : `Saved ${source.title.toLowerCase()} filters`));
            for (const value of [...sets[kind]].sort()) existing.append(makeRow(source, value));
            container.append(existing);
        }
        return container;
    }

    function renderClear(kind) {
        const container = el('div', 'xp-g-clear');
        const count = sets[kind].size;
        if (!count) return container;
        const source = sourceFor(kind);
        const busy = [...pending].some(key => key.startsWith(`${kind}:`));
        if (view.clearKind === kind) {
            container.classList.add('xp-g-notice', 'warning');
            container.append(el('p', '', kind === 'allowedUsers'
                ? `Remove all ${count} saved accounts? Your follow preference and other filters will be kept.`
                : kind === 'accounts' ? `Remove all ${count} specific accounts? Account rules and other filters will be kept.`
                    : `Remove all ${count} ${source.title.toLowerCase()} filters? Other filter types will be kept.`));
            const confirm = button('Remove all', () => mutate(kind, 'clear', undefined, () => { view.clearKind = null; }));
            confirm.disabled = busy;
            container.append(confirm, button('Cancel', () => { view.clearKind = null; render(); }, 'xp-g-button ghost'));
        } else {
            const clear = button(`Clear ${kind === 'allowedUsers' ? 'saved accounts' : kind === 'accounts' ? 'specific accounts' : source.title.toLowerCase()} (${count})`, () => { view.clearKind = kind; render(); }, 'xp-g-button ghost');
            clear.disabled = busy;
            container.append(clear);
        }
        return container;
    }

    function renderUsers() {
        const container = el('div', 'xp-g-users');
        container.append(settingSwitch('alwaysShowFollowing', 'Always show accounts I follow',
            'Applies when X provides follow status. Otherwise, your filters still apply.'));
        const accounts = el('section');
        const heading = el('div', 'xp-g-section-heading');
        heading.append(el('h3', '', 'Specific accounts'));
        accounts.append(heading, renderTextEditor('allowedUsers'),
            search('x-g-user-search', 'Search saved accounts', view.userQuery, value => { view.userQuery = value; }));
        const values = [...sets.allowedUsers].sort().filter(value => value.includes(view.userQuery.toLowerCase().replace(/^@/, '').trim()));
        const source = sourceFor('allowedUsers');
        for (const value of values) accounts.append(makeRow(source, value));
        if (!values.length) accounts.append(empty(sets.allowedUsers.size ? 'No matching accounts' : 'No saved accounts yet', 'Add an exact handle above to always keep that account visible.'));
        accounts.append(renderClear('allowedUsers'));
        container.append(accounts);
        return container;
    }

    function render(preserveFocus = true) {
        if (closed) return;
        const focused = document.activeElement;
        const focusId = preserveFocus && body.contains(focused)
            ? (focused === body && deferredFocusId ? deferredFocusId : focused.id) : '';
        const selection = focusId && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
        const scrollTop = body.scrollTop;
        const regionScroll = [...body.querySelectorAll('.xp-g-region-countries')].map(node => [node.id, node.scrollTop]);
        const count = filterTotal(sets, settings);
        // Keep the tab nodes stable so keyboard focus survives broadcasts.
        if (!tabs.children.length) {for (const [key, text] of [['add', 'Add filter'], ['saved', 'Saved filters'], ['allowed', 'Always Show'], ['behavior', 'Behavior']]) {
            const tab = button('', () => navigate(key));
            tab.id = `x-g-tab-${key}`; tab.dataset.tab = key; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', body.id);
            tab.append(el('span', 'xp-g-tab-label', text), el('span', 'xp-g-count')); tabs.append(tab);
            tab.addEventListener('keydown', event => {
                const items = [...tabs.children];
                let index = items.indexOf(tab);
                if (event.key === 'ArrowRight') index = (index + 1) % items.length;
                else if (event.key === 'ArrowLeft') index = (index + items.length - 1) % items.length;
                else if (event.key === 'Home') index = 0;
                else if (event.key === 'End') index = items.length - 1;
                else return;
                event.preventDefault(); navigate(items[index].dataset.tab); items[index].focus();
            });
        }}
        for (const tab of tabs.children) {
            const active = view.tab === tab.dataset.tab;
            tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
            const badge = tab.querySelector('.xp-g-count');
            badge.textContent = tab.dataset.tab === 'saved' ? String(count) : tab.dataset.tab === 'allowed' ? String(sets.allowedUsers.size) : '';
            badge.hidden = !badge.textContent;
        }
        body.setAttribute('aria-labelledby', `x-g-tab-${view.tab}`);
        const fragment = document.createDocumentFragment();
        if (view.editor) {
            const source = FILTERS.find(item => item.key === view.editor);
            const breadcrumb = createElement('nav', { className: 'xp-g-breadcrumb', 'aria-label': 'Filter navigation' });
            const trail = el('ol');
            const parent = el('li');
            const back = button('Add filter', () => navigate('add'), 'xp-g-breadcrumb-parent');
            back.id = 'x-g-filter-parent';
            parent.append(back);
            const current = el('li');
            current.setAttribute('aria-current', 'page');
            const editorTitle = el('h3', '', source.title);
            editorTitle.id = 'x-g-editor-title';
            editorTitle.tabIndex = -1;
            current.append(glyph('chevronRight', 16), editorTitle);
            trail.append(parent, current);
            breadcrumb.append(trail);
            fragment.append(breadcrumb);
            if (view.editor === COUNT_SOURCE.group) {
                fragment.append(renderAccounts({
                    settings, pending, drafts, findById, changeSettings, navigate, render, renderTextEditor, renderClear
                }));
            } else if (CATALOGS[view.editor]) fragment.append(renderCatalog(view.editor), renderClear(view.editor));
            else fragment.append(renderTextEditor(view.editor), renderClear(view.editor));
        } else fragment.append(view.tab === 'add' ? renderChooser() : view.tab === 'saved' ? renderLibrary() : view.tab === 'allowed' ? renderUsers() : renderBehavior(settings, settingSwitch));
        body.replaceChildren(fragment);
        body.scrollTop = preserveFocus ? scrollTop : 0;
        if (preserveFocus) {
            for (const [id, scroll] of regionScroll) {
                const replacement = findById(id);
                if (replacement) replacement.scrollTop = scroll;
            }
        }
        if (focusId) {
            const replacement = findById(focusId);
            if (replacement && body.contains(replacement) && !replacement.disabled) {
                deferredFocusId = '';
                replacement.focus({ preventScroll: true });
                if (selection) replacement.setSelectionRange(...selection);
            } else {
                deferredFocusId = replacement?.disabled ? focusId : '';
                body.focus({ preventScroll: true });
            }
        }
        status.textContent = statusText;
        status.classList.toggle('error', statusError);
    }

    if (embedded) {
        container.append(modal);
    } else {
        overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
        document.addEventListener('keydown', handleKeydown, true);
        document.body.append(overlay);
    }
    render(false);
    if (!embedded) title.focus({ preventScroll: true });
    return { overlay, close, updateList, updateSettings, updateProfile, navigate };
}
