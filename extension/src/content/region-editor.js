/** Region selections are per profile. The parent owns drafts and revisioned writes. */
import { canonicalCountry } from '../shared/constants.js';
import { createElement, formatCountryName } from '../shared/utils.js';
import { getRegionCountries, getRegionDescription, getIncludedRegionCountries, hasRegionCountrySelection } from '../shared/region-membership.js';
import { flagBesideName } from './icons.js';
import { dialogIcon as glyph } from './dialog-icons.js';
import { el, button, locationIcon } from './dialog-elements.js';
import { CATALOGS } from './filter-catalog.js';

export function renderRegions({
    regions, settings, pending, expandedRegions, regionQueries, view,
    changeSettings, mutate, search, empty, verifiedScopeNote, render
}) {
    function saveRegionCountries(regionKey, countries, { activate = false } = {}) {
        return changeSettings({ regionCountrySelection: {
            region: regionKey, countries: countries === null ? null : [...countries], ...(activate ? { activate: true } : {})
        } });
    }

    function renderRegion(item) {
        const regionKey = item.value;
        const id = encodeURIComponent(regionKey);
        const selected = regions.has(regionKey);
        const expanded = expandedRegions.has(regionKey);
        const countries = getRegionCountries(regionKey);
        const include = hasRegionCountrySelection(regionKey, settings.regionCountrySelections);
        const included = new Set(getIncludedRegionCountries(regionKey, settings.regionCountrySelections));
        const regionBusy = pending.has(`regions:${regionKey}`) || pending.has('regions:undefined');
        const busy = regionBusy || pending.has('settings');
        const row = el('section', 'xp-g-region');
        row.id = `x-g-region-${id}`;
        row.dataset.selected = String(selected);
        const heading = el('div', 'xp-g-region-heading');
        const disclosure = button('', () => {
            if (expandedRegions.has(regionKey)) expandedRegions.delete(regionKey);
            else expandedRegions.add(regionKey);
            render();
        }, 'xp-g-region-disclosure');
        disclosure.id = `x-g-region-expand-${id}`;
        disclosure.setAttribute('aria-expanded', String(expanded));
        disclosure.setAttribute('aria-controls', `x-g-region-panel-${id}`);
        disclosure.setAttribute('aria-label', `${expanded ? 'Hide' : 'View'} ${item.label} countries and region options`);
        const text = el('span', 'xp-g-region-text');
        const name = el('strong', '', item.label);
        name.id = `x-g-region-name-${id}`;
        const coverage = selected ? include ? `X label + ${included.size} of ${countries.length} countries` : countries.length ? `X label only · ${countries.length} countries available` : 'X label only'
            : countries.length ? `${countries.length} ${countries.length === 1 ? 'country' : 'countries'} · View list` : 'X label only';
        const coverageText = el('small', 'xp-g-region-coverage', coverage);
        coverageText.id = `x-g-region-coverage-${id}`;
        disclosure.setAttribute('aria-describedby', coverageText.id);
        text.append(name, coverageText);
        const arrow = glyph('chevronRight', 16);
        arrow.classList.add('xp-g-region-chevron');
        disclosure.append(locationIcon('regions', regionKey), text, arrow);
        const toggle = el('label', 'xp-g-region-toggle');
        const input = createElement('input', {
            type: 'checkbox', id: `x-g-choice-regions-${id}`, 'aria-label': `Filter ${item.label}`
        });
        input.checked = selected;
        input.disabled = busy;
        input.addEventListener('change', () => {
            if (input.checked) expandedRegions.add(regionKey);
            mutate('regions', input.checked ? 'add' : 'remove', regionKey);
        });
        toggle.append(input);
        heading.append(disclosure, toggle);
        const panel = el('div', 'xp-g-region-panel');
        panel.id = `x-g-region-panel-${id}`;
        panel.hidden = !expanded;
        panel.setAttribute('role', 'group');
        panel.setAttribute('aria-labelledby', name.id);
        if (expanded) {
            if (countries.length) {
                const description = getRegionDescription(regionKey);
                if (description) panel.append(el('p', 'xp-g-region-definition', description));
                const controls = el('div', 'xp-g-region-controls');
                const inclusion = el('label', 'xp-g-region-include');
                const includeInput = createElement('input', { type: 'checkbox', id: `x-g-region-include-${id}` });
                includeInput.checked = include;
                includeInput.disabled = busy;
                includeInput.addEventListener('change', () => saveRegionCountries(regionKey, includeInput.checked ? countries : null,
                    { activate: includeInput.checked }));
                inclusion.append(includeInput, el('span', '', 'Include countries'));
                const count = el('span', 'xp-g-region-member-count', include ? `${included.size} of ${countries.length} included` : `${countries.length} countries & territories`);
                controls.append(inclusion, count);
                panel.append(controls);
                if (!selected) panel.append(el('p', 'xp-g-region-hint', 'Choosing countries automatically enables this region. Include countries selects all.'));
                else if (!include) panel.append(el('p', 'xp-g-region-hint', 'Choose individual countries below, or use Include countries to select them all.'));
                const tools = el('div', 'xp-g-region-country-tools');
                tools.append(search(`x-g-region-search-${id}`, `Search ${item.label} countries`, regionQueries[regionKey] || '', value => { regionQueries[regionKey] = value; }));
                const actions = el('div', 'xp-g-region-country-actions');
                for (const [title, members] of [['All', countries], ['None', []]]) {
                    const action = button(title, () => saveRegionCountries(regionKey, members, { activate: members.length > 0 }), 'xp-g-button ghost');
                    action.id = `x-g-region-${title.toLowerCase()}-${id}`;
                    action.setAttribute('aria-label', `${title === 'All' ? 'Include all' : 'Deselect all'} ${item.label} countries`);
                    action.disabled = busy;
                    actions.append(action);
                }
                tools.append(actions);
                panel.append(tools);
                const countryQuery = (regionQueries[regionKey] || '').trim().toLocaleLowerCase();
                const canonicalCountryQuery = canonicalCountry((regionQueries[regionKey] || '').trim());
                const members = countries.filter(country => `${country} ${formatCountryName(country)}`.toLocaleLowerCase().includes(countryQuery) ||
                    (countryQuery && country === canonicalCountryQuery));
                const grid = el('div', 'xp-g-region-countries');
                grid.id = `x-g-region-countries-${id}`;
                grid.setAttribute('role', 'group');
                grid.setAttribute('aria-label', `${item.label} countries`);
                for (const country of members) {
                    const label = el('label', 'xp-g-region-country');
                    const member = createElement('input', { type: 'checkbox', id: `x-g-region-country-${id}-${encodeURIComponent(country)}` });
                    member.checked = include && included.has(country);
                    member.disabled = busy;
                    member.addEventListener('change', () => {
                        const next = new Set(getIncludedRegionCountries(regionKey, settings.regionCountrySelections));
                        if (member.checked) next.add(country); else next.delete(country);
                        saveRegionCountries(regionKey, countries.filter(value => next.has(value)), { activate: member.checked });
                    });
                    label.dataset.selected = String(member.checked);
                    label.dataset.disabled = String(member.disabled);
                    const flag = flagBesideName(country);
                    label.append(member);
                    if (flag) label.append(flag);
                    label.append(el('span', '', formatCountryName(country)));
                    grid.append(label);
                }
                panel.append(grid);
                if (!members.length) panel.append(el('p', 'xp-g-region-hint', 'No matching countries. Your selection is unchanged.'));
            } else panel.append(el('p', 'xp-g-region-hint', 'This saved label has no country mapping. It still matches the region reported by X.'));
        }
        row.append(heading, panel);
        return row;
    }

    const container = el('div', 'xp-g-regions');
    const toolbar = el('div', 'xp-g-catalog-tools');
    const segmented = el('div', 'xp-g-segmented');
    for (const [selected, text] of [[false, 'All'], [true, `Selected (${regions.size})`]]) {
        const choice = button(text, () => { view.selectedOnly = selected; render(); });
        choice.id = `x-g-catalog-${selected ? 'selected' : 'all'}`;
        choice.setAttribute('aria-pressed', String(view.selectedOnly === selected));
        segmented.append(choice);
    }
    toolbar.append(search('x-g-catalog-search', 'Find region or country', view.catalogQuery, value => { view.catalogQuery = value; }), segmented);
    const query = view.catalogQuery.trim().toLocaleLowerCase();
    const canonicalQuery = canonicalCountry(view.catalogQuery.trim());
    const catalog = [...CATALOGS.regions];
    for (const value of regions) if (!catalog.some(item => item.value === value)) catalog.push({ value, label: value });
    const shown = catalog.filter(item => (!view.selectedOnly || regions.has(item.value)) && (
        `${item.label} ${item.value} ${getRegionCountries(item.value).map(formatCountryName).join(' ')}`.toLocaleLowerCase().includes(query) ||
        (query && getRegionCountries(item.value).includes(canonicalQuery))));
    const includedCountries = new Set([...regions].flatMap(regionKey => getIncludedRegionCountries(regionKey, settings.regionCountrySelections)));
    const summary = [`${regions.size} ${regions.size === 1 ? 'region' : 'regions'} selected`];
    if (includedCountries.size) summary.push(`${includedCountries.size} ${includedCountries.size === 1 ? 'country' : 'countries'} included`);
    summary.push(`${shown.length} shown`);
    container.append(el('p', 'xp-g-help', 'Select an X region label, or expand a region to choose countries and territories.'),
        ...verifiedScopeNote(), toolbar, el('p', 'xp-g-catalog-summary', summary.join(' · ')));
    const list = el('div', 'xp-g-region-list');
    for (const item of shown) list.append(renderRegion(item));
    container.append(list);
    if (!shown.length) {
        container.append(empty(view.selectedOnly && !regions.size ? 'Nothing selected yet' : 'No matching regions',
            'Your other selections are still saved.', 'Show all', () => { view.catalogQuery = ''; view.selectedOnly = false; render(); }));
    } else container.append(el('p', 'xp-g-region-note', 'Countries can belong to several regions. Other region and country filters still apply when you deselect a country here.'));
    return container;
}
