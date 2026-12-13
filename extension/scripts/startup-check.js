/* eslint-env browser */
/** Local, opt-in Chrome check. Counts and timings live only in this tab. */
(() => {
    if (location.pathname !== '/home') return;
    const host = document.createElement('aside');
    host.id = 'xposed-startup-check';
    host.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:2147483647;max-width:92vw';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
        section { background:#101923; color:#f0f6fc; border:1px solid #455869; border-radius:14px;
            padding:14px 16px; font:13px/1.55 system-ui; box-shadow:0 4px 22px #0004 }
        strong { color:#80e6bd; font-size:14px }
        button { float:right; margin-left:14px; border:none; background:none; color:white; cursor:pointer }
        pre { margin:10px 0 6px; font:12px/1.6 monospace; user-select:text }
        small { color:#b9c9d8 }
    `;
    const panel = document.createElement('section');
    const title = document.createElement('strong');
    title.textContent = chrome.runtime.getManifest().name;
    const close = document.createElement('button');
    close.textContent = 'Close';
    const summary = document.createElement('pre');
    const help = document.createElement('small');
    help.textContent = 'Hover a badge, scroll and open Blocking.';
    panel.append(close, title, summary, help);
    root.append(style, panel);

    const duration = value => value === undefined ? 'waiting' : Math.round(value) + ' ms';
    let firstPost, firstBadge, hoverStart, hover, cardDismissed = false;
    let scrolled = false, opened = false, closed = false, duplicates = 0;
    const listeners = new AbortController();
    const options = { signal: listeners.signal, capture: true, passive: true };
    document.addEventListener('pointerover', event => {
        if (event.target.closest?.('.x-info-badge') && hoverStart === undefined) hoverStart = performance.now();
    }, options);
    document.addEventListener('pointerout', event => {
        if (!event.relatedTarget?.closest?.('.x-info-badge')) hoverStart = undefined;
    }, options);
    window.addEventListener('scroll', () => { scrolled ||= scrollY > 80; }, options);
    let timer;
    const stop = () => {
        clearTimeout(timer);
        listeners.abort();
        host.remove();
    };
    close.addEventListener('click', stop);
    window.addEventListener('pagehide', stop, options);
    const status = value => value ? 'yes' : '—';

    function update() {
        if (location.pathname !== '/home' || !chrome.runtime.id) return stop();
        const now = performance.now();
        const posts = document.querySelectorAll('article[data-testid="tweet"], article[data-xp-post]');
        const badges = document.querySelectorAll('article .x-info-badge');
        if (posts.length) firstPost ??= now;
        if (badges.length) firstBadge ??= now;
        let repeated = 0;
        const owners = new Set();
        for (const badge of badges) {
            const owner = badge.closest('[data-x-screen-name]');
            if (!owner) continue;
            if (owners.has(owner)) repeated++;
            owners.add(owner);
        }
        duplicates = Math.max(duplicates, repeated);
        if (document.querySelector('.x-posed-hovercard-visible')) {
            if (hoverStart !== undefined) hover ??= now - hoverStart;
        } else if (hover !== undefined) cardDismissed = true;
        if (document.querySelector('.x-blocker-modal')) opened = true;
        else if (opened) closed = true;

        const lines = [
            'First post   ' + duration(firstPost) + '   Badge  ' + duration(firstBadge),
            'Posts ' + posts.length + '   Badges ' + badges.length + '   Duplicates ' + duplicates,
            'Hover ' + duration(hover) + '   Dismissed ' + status(cardDismissed),
            'Scrolled ' + status(scrolled) + '   Opened ' + status(opened) + '   Closed ' + status(closed)
        ].join('\n');
        if (summary.textContent !== lines) summary.textContent = lines;
        if (document.body && !host.isConnected) document.body.append(host);
        if (now < 120000) timer = setTimeout(update, firstBadge === undefined || hoverStart !== undefined ? 80 : 300);
        else {
            listeners.abort();
            help.textContent = 'Finished. Reload Home to run again.';
        }
    }
    update();
})();
