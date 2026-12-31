const api = globalThis.browser?.i18n ?? globalThis.chrome?.i18n;

export function message(key, ...values) {
    return api.getMessage(key, values);
}

// Only replace text on leaf elements, preserving icons and event handlers.
export function localizePage() {
    document.documentElement.lang = message('language');
    for (const attribute of ['text', 'title', 'aria-label']) {
        const marker = 'data-i18n-' + attribute;
        for (const node of document.querySelectorAll('[' + marker + ']')) {
            const value = message(node.getAttribute(marker));
            if (!value) continue;
            if (attribute === 'text') node.textContent = value;
            else node.setAttribute(attribute, value);
        }
    }
}
