/** Own the current panel and release shortcuts that wait for the editor to mount. */
export function setupNav({ getBlockingEditor, loadBlocking, loadStatistics }) {
    let pendingReleaseNavigation = null;
    const items = [...document.querySelectorAll('.xp-nav-item[data-target]')];
    const panels = [...document.querySelectorAll('.xp-panel')];
    const showPanel = target => {
        // A later click or browser-history navigation supersedes any release
        // shortcut waiting for the asynchronous settings editor to be ready.
        pendingReleaseNavigation = null;
        for (const panel of panels) {
            const active = panel.id === target;
            panel.classList.toggle('active', active);
            panel.hidden = !active;
        }
        for (const item of items) {
            const active = item.dataset.target === target;
            item.classList.toggle('active', active);
            if (active) item.setAttribute('aria-current', 'page');
            else item.removeAttribute('aria-current');
            item.setAttribute('aria-controls', item.dataset.target);
        }
        if (target === 'panel-stats') void loadStatistics();
        if (target === 'panel-blocking') void loadBlocking();
    };
    // Toolbar shortcuts open the existing section, never a separate editor.
    const showHashPanel = () => {
        const target = window.location.hash.slice(1);
        showPanel(items.some(item => item.dataset.target === target) ? target : 'panel-general');
    };
    showHashPanel();
    window.addEventListener('hashchange', showHashPanel);
    const shortcuts = [...document.querySelectorAll('.xp-nav-support[data-target], .whats-new-open[data-target]')];
    for (const item of [...items, ...shortcuts]) {
        item.addEventListener('click', event => {
            event.preventDefault();
            if (item.classList.contains('whats-new-open')) document.getElementById('whats-new-close')?.click();
            showPanel(item.dataset.target);
            const url = new URL(window.location.href);
            url.hash = item.dataset.target;
            window.history.replaceState({}, document.title, url);
            window.scrollTo({ top: 0, behavior: 'auto' });
            if (item.classList.contains('whats-new-open')) {
                const { target, blockingTab, blockingEditor: editor, focusId } = item.dataset;
                // The bundled links name the destination. The editor validates tabs and sources.
                if (target === 'panel-blocking' && blockingTab) {
                    pendingReleaseNavigation = { target, tab: blockingTab, editor, focusId };
                } else if (target === 'panel-display' && focusId) {
                    pendingReleaseNavigation = { target, focusId };
                }
                if (applyPendingReleaseNavigation()) return;
                const heading = document.getElementById(item.dataset.target)?.querySelector('.section-title, .xp-g-title');
                if (heading) {
                    heading.tabIndex = -1;
                    heading.focus({ preventScroll: true });
                }
            }
        });
    }

    /** Open an existing settings destination without selecting or saving a preference. */
    function applyPendingReleaseNavigation() {
        const destination = pendingReleaseNavigation;
        if (!destination) return false;
        if (!document.getElementById(destination.target)?.classList.contains('active')) {
            pendingReleaseNavigation = null;
            return false;
        }
        if (destination.tab) {
            const editor = getBlockingEditor();
            if (!editor) return false;
            editor.navigate(destination.tab, destination.editor);
        }
        const control = document.getElementById(destination.focusId);
        if (control?.disabled) return false;
        pendingReleaseNavigation = null;
        control?.focus({ preventScroll: true });
        (control?.closest('.option-row, .xp-g-setting') || control)?.scrollIntoView({ block: 'nearest' });
        return true;
    }

    return applyPendingReleaseNavigation;
}
