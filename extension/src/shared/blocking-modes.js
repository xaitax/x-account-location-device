export const BLOCKING_MODES = Object.freeze({
    hide: 'Hide',
    highlight: 'Highlight',
    dim: 'Dim',
    collapse: 'Collapse'
});

export function defaultBlockingMode(settings) {
    const mode = settings?.alternateBlockingMode;
    if (mode === 'dim' || mode === 'collapse') return mode;
    return settings?.highlightBlockedTweets === true ? 'highlight' : 'hide';
}

export function blockingModePatch(mode) {
    return mode === 'dim' || mode === 'collapse'
        ? { alternateBlockingMode: mode }
        : { alternateBlockingMode: '', highlightBlockedTweets: mode === 'highlight' };
}

const STRENGTH = { highlight: 0, dim: 1, collapse: 2, hide: 3 };

export function strongerBlockingMode(left, right) {
    return (STRENGTH[left] ?? -1) >= (STRENGTH[right] ?? -1) ? left : right;
}
