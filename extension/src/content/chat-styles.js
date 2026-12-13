/** Share the bundled badge stylesheet across Chat shadow roots in one page session. */
export function createChatStyles(current, url) {
    let chatSheet;
    return async root => {
        if (current.disposed) return;
        chatSheet ||= fetch(url).then(async response => {
            if (!response.ok) throw new Error('Chat stylesheet unavailable');
            const css = await response.text();
            if (typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync(css);
                return { sheet, css };
            }
            return { css };
        }).catch(error => {
            chatSheet = null;
            throw error;
        });
        const styles = await chatSheet;
        if (current.disposed) return;
        if (styles.sheet && 'adoptedStyleSheets' in root) {
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, styles.sheet];
            return () => { root.adoptedStyleSheets = root.adoptedStyleSheets.filter(sheet => sheet !== styles.sheet); };
        }
        const style = document.createElement('style');
        style.textContent = styles.css;
        root.append(style);
        return () => style.remove();
    };
}
