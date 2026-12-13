import { createElement } from '../shared/utils.js';
import { flagBesideName } from './icons.js';
import { dialogIcon as glyph } from './dialog-icons.js';

export function el(tag, className, text) {
    return createElement(tag, { ...(className ? { className } : {}), ...(text !== undefined ? { textContent: text } : {}) });
}

export function button(text, onClick, className = 'xp-g-button') {
    const result = el('button', className, text);
    result.type = 'button';
    result.addEventListener('click', onClick);
    return result;
}

export function iconButton(label, icon, onClick) {
    const result = button('', onClick, 'xp-g-icon-button');
    result.setAttribute('aria-label', label);
    result.title = label;
    result.append(glyph(icon, 18));
    return result;
}

export function locationIcon(kind, value) {
    if (kind === 'countries') return flagBesideName(value);
    if (kind !== 'regions') return null;
    const icon = el('span', 'xp-g-region-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.append(glyph('map', 18));
    return icon;
}
