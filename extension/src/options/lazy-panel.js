/** A hidden panel does no work. Loading, retries and cleanup belong to each view. */
export function createLazyPanel({ host, isActive, load, mount, retryLabel, onReady }) {
    let view;
    let pending;
    let disposed = false;

    async function refresh() {
        if (!host || disposed || !isActive()) return;
        if (pending) return pending;
        if (view) return view.refresh?.();
        host.setAttribute('aria-busy', 'true');
        const request = load().then(module => {
            if (pending !== request || !isActive()) return;
            host.textContent = '';
            view = mount(module, host);
            onReady?.();
            return view.refresh?.();
        }).catch(error => {
            if (pending !== request) return;
            console.error('Could not load settings panel', error);
            if (!view) {
                const retry = document.createElement('button');
                retry.className = 'btn btn-secondary';
                retry.textContent = retryLabel;
                retry.addEventListener('click', refresh);
                host.replaceChildren(retry);
            }
        }).finally(() => {
            if (pending !== request) return;
            host.removeAttribute('aria-busy');
            pending = null;
        });
        pending = request;
        return pending;
    }

    function reset() {
        pending = null;
        host?.removeAttribute('aria-busy');
        view?.destroy();
        view = null;
    }

    return {
        get view() { return view; },
        get loading() { return !!pending; },
        refresh,
        reset,
        destroy() {
            disposed = true;
            reset();
        }
    };
}
