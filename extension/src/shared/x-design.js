/**
 * X's two web designs. X is moving accounts from its classic web app to a rebuilt
 * one; X-Posed supports both (see x-layout.js), and the popup shows which one the
 * active tab runs.
 */
import { MESSAGE_TYPES } from './constants.js';
import { isXWebApp } from './x-layout.js';

export const X_DESIGN = Object.freeze({ NEW: 'new', CLASSIC: 'classic' });

const X_TAB = /^https?:\/\/(?:[^/.]+\.)?(?:x|twitter)\.com\//i;

/**
 * @param {Document} [doc]
 * @returns {'new'|'classic'}
 */
export function xDesignOf(doc = globalThis.document) {
    return isXWebApp(doc) ? X_DESIGN.NEW : X_DESIGN.CLASSIC;
}

/**
 * The X design of the active tab, as its content script reports it. Null when the
 * active tab is not X or cannot answer, for example until it reloads after an
 * extension update.
 * @returns {Promise<'new'|'classic'|null>}
 */
export async function readActiveTabDesign(api) {
    try {
        const [tab] = await api.tabs.query({ active: true, currentWindow: true });
        if (!Number.isInteger(tab?.id) || !X_TAB.test(tab.url || '')) return null;
        const response = await api.tabs.sendMessage(tab.id, { type: MESSAGE_TYPES.GET_X_DESIGN });
        if (response?.success !== true) return null;
        return Object.values(X_DESIGN).includes(response.design) ? response.design : null;
    } catch {
        return null;
    }
}
