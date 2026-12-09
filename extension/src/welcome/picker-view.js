/** Step 3 of the setup guide: popular countries, whole regions and search. */
import { flagImage } from '../content/icons.js';
import { formatCountryName } from '../shared/utils.js';
import { REGION_LIST, REGION_NAMES } from '../shared/constants.js';
import {
    POPULAR_COUNTRIES, FEATURED_REGIONS, tileState, chipState, tapCountry, tapRegion,
    regionCaption, searchLocations, createTapQueue
} from './picker-state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function flag(country) {
    const image = flagImage(country);
    // Without X's emoji images the name alone still identifies the country.
    image?.addEventListener('error', () => image.remove(), { once: true });
    return image;
}

function searchIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('class', 'guide-search-icon');
    svg.setAttribute('aria-hidden', 'true');
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '11');
    circle.setAttribute('cy', '11');
    circle.setAttribute('r', '6.5');
    const handle = document.createElementNS(SVG_NS, 'path');
    handle.setAttribute('d', 'M16 16l4.5 4.5');
    svg.append(circle, handle);
    return svg;
}

/**
 * `send(message)` saves through the profile client; `onStatus(state)` receives
 * 'saving' | 'saved' | 'error'; `announce(text)` speaks hints to screen readers.
 */
export function mountPicker(container, { send, onStatus = () => {}, announce = () => {} }) {
    const queue = createTapQueue(send);
    let selection = null;
    const tiles = new Map();
    const chips = new Map();

    async function tap(kind, key, button) {
        if (!selection || queue.pending(`${kind}:${key}`)) return;
        const result = kind === 'country' ? tapCountry(key, selection) : tapRegion(key, selection);
        if (result.hint) {
            hint.textContent = result.hint;
            announce(result.hint);
            return;
        }
        hint.textContent = '';
        button.setAttribute('aria-busy', 'true');
        onStatus('saving');
        const saved = await queue.run(`${kind}:${key}`, result.messages);
        button.removeAttribute('aria-busy');
        onStatus(saved ? 'saved' : 'error');
    }

    function tile(country) {
        const button = element('button', 'guide-tile');
        button.type = 'button';
        const image = flag(country);
        if (image) button.append(image);
        button.append(element('span', 'guide-tile-name', formatCountryName(country)), element('span', 'guide-tile-note'));
        button.addEventListener('click', () => tap('country', country, button));
        tiles.set(country, button);
        return button;
    }

    function chip(region) {
        const button = element('button', 'guide-chip');
        button.type = 'button';
        button.append(element('span', 'guide-chip-name', REGION_NAMES[region]), element('span', 'guide-chip-note'));
        button.addEventListener('click', () => tap('region', region, button));
        chips.set(region, button);
        return button;
    }

    const popular = element('div');
    const popularLabel = element('p', 'guide-label', 'Popular');
    popularLabel.id = 'guide-popular-label';
    const grid = element('div', 'guide-tiles');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-labelledby', popularLabel.id);
    for (const country of POPULAR_COUNTRIES) grid.append(tile(country));
    popular.append(popularLabel, grid);

    const regions = element('div');
    const regionsLabel = element('p', 'guide-label', 'Whole regions');
    regionsLabel.id = 'guide-regions-label';
    const row = element('div', 'guide-chips-row');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-labelledby', regionsLabel.id);
    for (const region of FEATURED_REGIONS) row.append(chip(region));
    const others = REGION_LIST.map(region => region.key).filter(region => !FEATURED_REGIONS.includes(region));
    const more = element('button', 'guide-chip guide-chip-more', `More regions (${others.length})`);
    more.type = 'button';
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => {
        more.remove();
        for (const region of others) row.append(chip(region));
        if (selection) render(selection);
        chips.get(others[0])?.focus();
    });
    row.append(more);
    regions.append(regionsLabel, row);

    const search = element('div', 'guide-search');
    const input = element('input');
    input.type = 'search';
    input.placeholder = 'Search all countries, territories and regions';
    input.setAttribute('aria-label', 'Search countries, territories and regions');
    input.autocomplete = 'off';
    const results = element('ul', 'guide-results');
    results.setAttribute('aria-label', 'Search results');
    search.append(searchIcon(), input, results);

    const hint = element('p', 'guide-hint');
    hint.setAttribute('aria-live', 'polite');

    function renderResults() {
        // A save re-renders the list; keep keyboard focus on the same result.
        const focusedKey = results.contains(document.activeElement) ? document.activeElement.dataset.key : null;
        results.replaceChildren();
        for (const result of searchLocations(input.value)) {
            const item = element('li');
            const button = element('button', 'guide-result');
            button.type = 'button';
            button.dataset.key = `${result.kind}:${result.key}`;
            const state = !selection ? 'off' : result.kind === 'country'
                ? tileState(result.key, selection).state : chipState(result.key, selection).state;
            button.dataset.state = state;
            if (result.kind === 'country') {
                const image = flag(result.key);
                if (image) button.append(image);
            }
            const labels = { on: 'Blocked', via: 'Blocked by region', full: 'Blocked', partial: 'Partly blocked' };
            button.append(element('span', '', result.label),
                element('span', 'guide-result-kind', labels[state] || (result.kind === 'region' ? 'Region' : '')));
            button.addEventListener('click', () => tap(result.kind, result.key, button));
            item.append(button);
            results.append(item);
        }
        if (focusedKey) [...results.querySelectorAll('button')].find(button => button.dataset.key === focusedKey)?.focus();
    }
    input.addEventListener('input', renderResults);
    input.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); results.querySelector('button')?.focus(); }
        if (event.key === 'Enter') { event.preventDefault(); results.querySelector('button')?.click(); }
    });
    results.addEventListener('keydown', event => {
        const buttons = [...results.querySelectorAll('button')];
        const index = buttons.indexOf(document.activeElement);
        if (event.key === 'ArrowDown') { event.preventDefault(); buttons[Math.min(index + 1, buttons.length - 1)]?.focus(); }
        if (event.key === 'ArrowUp') { event.preventDefault(); (index <= 0 ? input : buttons[index - 1]).focus(); }
        if (event.key === 'Escape') { input.value = ''; renderResults(); input.focus(); }
    });

    popular.append(hint);
    container.replaceChildren(popular, regions, search);

    function render(next) {
        selection = next;
        for (const [country, button] of tiles) {
            const state = tileState(country, selection);
            button.dataset.state = state.state;
            button.setAttribute('aria-pressed', String(state.state !== 'off'));
            button.querySelector('.guide-tile-note').textContent = state.state === 'via' ? `in ${REGION_NAMES[state.region]}` : '';
        }
        for (const [region, button] of chips) {
            const state = chipState(region, selection);
            button.dataset.state = state.state;
            button.setAttribute('aria-pressed', state.state === 'full' ? 'true' : state.state === 'partial' ? 'mixed' : 'false');
            button.querySelector('.guide-chip-note').textContent = state.state === 'partial'
                ? `${state.selected} of ${state.size}` : regionCaption(region);
        }
        if (input.value) renderResults();
    }

    return { render, destroy: () => container.replaceChildren() };
}
