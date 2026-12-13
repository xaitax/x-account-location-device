/** Pointer, keyboard, focus and network lifecycle of the single shared hovercard. */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES } from '../shared/constants.js';
import { LRUCache } from '../shared/lru-cache.js';
import { metadataObservedAt } from '../shared/account-metadata.js';
import { dialogIcon } from './dialog-icons.js';
import { getProfile } from './profile-cache.js';
import { resolveDisplayNamePresentation } from './display-name.js';
import { createHovercardPng } from './hovercard-image.js';
import { createQuickFilterControl } from './hovercard-filters.js';
import { createCardTooltip } from './hovercard-tooltip.js';
import { resolveCardAvatar } from './hovercard-avatar.js';
import { hasUsableMetadata, mergeHovercardInfo, selectKnownHovercardInfo, sameMetadataSnapshot } from './hovercard-data.js';
import {
    CARD_ID, createEl, setLocationWarningHelp, positionCard, describeHovercardError, buildCardContent
} from './hovercard-view.js';

function syncBadgeInfo(screenName, info, initialInfo) {
    if (!info || info === initialInfo || (info.location === initialInfo?.location && info.device === initialInfo?.device &&
        (info.locationAccurate === false) === (initialInfo?.locationAccurate === false) &&
        JSON.stringify(info.meta) === JSON.stringify(initialInfo?.meta) &&
        metadataObservedAt(info) === metadataObservedAt(initialInfo))) return;
    try {
        document.dispatchEvent(new CustomEvent('xposed:authoritative-info', {
            detail: { screenName, info }
        }));
    } catch { /* CustomEvent unsupported: non-fatal. */ }
}

// Touch / no-hover devices (e.g. Firefox for Android) have no mouseenter/mouseleave,
// so the dossier opens on tap instead of hover (see attach()).
const TOUCH = !(typeof window !== 'undefined' && window.matchMedia &&
    window.matchMedia('(hover: hover)').matches);
const HOVER_INTENT_MS = 300;

class HovercardController {
    constructor() {
        this.card = null;
        this.hideTimeout = null;
        this.hoverIntent = null;
        this.currentAnchor = null;
        this.currentScreenName = '';
        this.viewId = 0;
        this.generation = 0;
        this.allowlistState = null;
        this.imageState = null;
        this.actionTooltip = null;
        this.allowlistWrites = new Map();
        this.filterContext = null;
        this.quickFilterState = null;
        this.quickFilterWrites = new Map();
        this._clickMode = false;

        // Per-session cache to avoid repeated API hits while you hover around.
        // Bounded LRU so a long browsing session can't grow it without limit
        // (entries are also TTL-checked on read). checkedAt is only a short
        // revalidation receipt, not a new observation or a renewed hard expiry.
        // screenName -> { data, fetchedAt, checkedAt }
        this.hoverCache = new LRUCache(200);
        this.inFlight = new Map(); // screenName -> Promise
        this.cacheTtlMs = 60 * 1000; // 60s

        // Coalesce scroll/resize reposition work into a single rAF tick.
        this._repositionRafId = null;
        this._anchorRoot = null;

        this._handleCardEnter = this._handleCardEnter.bind(this);
        this._handleCardLeave = this._handleCardLeave.bind(this);
        this._handleScroll = this._handleScroll.bind(this);
        this._handleOutsideTap = this._handleOutsideTap.bind(this);
        this._handleKeyDown = this._handleKeyDown.bind(this);
        this._handleClose = this._handleClose.bind(this);
        this._handleFocusOut = this._handleFocusOut.bind(this);
        this._handleHoverIntentCancel = this._handleHoverIntentCancel.bind(this);
    }

    /** Focus in Chat's shadow tree is retargeted to its host at document level. */
    _hasFocus(container) {
        if (!container) return false;
        const root = container.getRootNode?.();
        return container.contains(root?.activeElement || document.activeElement);
    }

    _shadowRoot(anchor) {
        const root = anchor?.getRootNode?.();
        return root?.host && typeof root.addEventListener === 'function' ? root : null;
    }

    /** Native shadow-tree scrolling never reaches the window capture listener. */
    _setAnchorRoot(root) {
        if (root === this._anchorRoot) return;
        this._anchorRoot?.removeEventListener('scroll', this._handleScroll, true);
        this._anchorRoot = root;
        this._anchorRoot?.addEventListener('scroll', this._handleScroll, true);
    }

    /** Private content-session state: never fetch settings or expose a page-global mutation API. */
    configureFilters(context) {
        this.filterContext = typeof context?.getState === 'function' && typeof context?.sendMessage === 'function'
            ? context : null;
    }

    /** Retire actions when the filter context changes; public account data stays warm. */
    resetProfileContext() {
        this.generation++;
        this.hide();
        this.inFlight.clear();
        this.allowlistWrites.clear();
        this.quickFilterWrites.clear();
    }

    syncFilters() {
        this.quickFilterState?.refresh();
    }

    _createQuickFilters(handle, info, viewId) {
        if (!this.filterContext) return null;
        const generation = this.generation;
        let control = null;
        const isCurrent = () => control !== null && this.generation === generation && this.viewId === viewId &&
            this.currentScreenName === handle && this.quickFilterState === control &&
            this.card?.classList.contains('x-posed-hovercard-visible') && this.card.contains(control.element);
        control = createQuickFilterControl({
            handle, info, ...this.filterContext, writes: this.quickFilterWrites, isCurrent,
            onChange: () => {
                if (isCurrent() && this.currentAnchor?.isConnected) positionCard(this.card, this.currentAnchor);
            }
        });
        return control;
    }

    /** The setup guide's sample card: the real quick-filter buttons, showing real state, that never save. */
    _createDemoQuickFilters(handle, info, demoCard) {
        if (typeof demoCard?.getState !== 'function') return null;
        return createQuickFilterControl({
            handle, info, getState: demoCard.getState,
            sendMessage: () => Promise.resolve({ success: false, error: 'Demo card' }),
            onChange: () => {
                if (this.card && this.currentAnchor?.isConnected) positionCard(this.card, this.currentAnchor);
            }
        });
    }

    /** Taps on a demo card's shield or quick filters become hints before their own handlers run. */
    _guardDemoCard(card) {
        if (!card || this._demoGuardedCard === card) return;
        this._demoGuardedCard = card;
        card.addEventListener('click', event => {
            if (!this._demo) return;
            const control = event.target?.closest?.('.x-posed-allowlist-button, .x-posed-quick-filters button');
            if (!control) return;
            event.preventDefault();
            event.stopPropagation();
            this._demo.onAction?.(control);
        }, true);
    }

    _disposeQuickFilters() {
        this.quickFilterState?.dispose();
        this.quickFilterState = null;
    }

    /**
     * @param {HTMLElement} badgeEl
     * @param {object} opts
     * @param {boolean} [opts.clickToOpen] - open on click instead of hover (issue #38).
     *   Touch devices always use click regardless, since they have no hover at all.
     */
    attach(badgeEl, { screenName, displayName = '', displayNamePresentation = null, info, getInfo = null, csrfToken = null, clickToOpen = false, demo = false, demoCard = null }) {
        if (!badgeEl || badgeEl.dataset.xPosedHovercardAttached === 'true') return;
        badgeEl.dataset.xPosedHovercardAttached = 'true';
        const detailsButton = badgeEl.querySelector('.x-badge-details');
        detailsButton?.setAttribute('aria-haspopup', 'dialog');
        detailsButton?.setAttribute('aria-controls', CARD_ID);
        detailsButton?.setAttribute('aria-expanded', 'false');

        const useClick = TOUCH || clickToOpen;

        // The details control, optional info hint and pill gaps all open the
        // card. Share has its own action and must never toggle account details.
        badgeEl.addEventListener('click', e => {
            this._cancelHoverIntent();
            if (e.target.closest('.x-capture-btn')) return;
            e.preventDefault();
            e.stopPropagation();
            const open = this.currentAnchor === badgeEl &&
                this.card?.classList.contains('x-posed-hovercard-visible');
            if (open && this._clickMode) this.hide();
            else {
                this.show(badgeEl, { screenName, displayName, displayNamePresentation, info, getInfo, csrfToken, clickToOpen: true, demo, demoCard });
                if (e.detail === 0) this.card?.querySelector('.x-posed-card-close')?.focus({ preventScroll: true });
            }
        });
        if (!useClick) {
            const onEnter = () => {
                this._scheduleHoverIntent(badgeEl, { screenName, displayName, displayNamePresentation, info, getInfo, csrfToken, demo, demoCard });
            };
            const onLeave = () => {
                this._cancelHoverIntent(badgeEl);
                this.hideSoon();
            };
            badgeEl.addEventListener('mouseenter', onEnter);
            badgeEl.addEventListener('mouseleave', onLeave);
        }
        badgeEl.addEventListener('focusin', this._handleCardEnter);
        badgeEl.addEventListener('focusout', this._handleFocusOut);

        // Mark for cleanup by content-script cleanup routines.
        badgeEl.classList.add('x-posed-has-hovercard');
    }

    _scheduleHoverIntent(anchorEl, options) {
        this._cancelHoverIntent();
        const visible = this.card?.classList.contains('x-posed-hovercard-visible');
        if (visible && this.currentAnchor === anchorEl) {
            this._handleCardEnter();
            return;
        }
        // Passing another badge must not interrupt a pinned card, a keyboard
        // reader or an explicit Copy/Save operation. Clicking can still switch.
        if (!anchorEl?.isConnected || document.hidden || this._clickMode || this.imageState?.pending || this.quickFilterState?.pending ||
            (visible && (this._hasFocus(this.card) || this._hasFocus(this.currentAnchor)))) return;

        this._clearHideTimeout();
        const intent = { anchor: anchorEl, options, generation: this.generation, timer: null,
            root: this._shadowRoot(anchorEl) };
        this.hoverIntent = intent;
        intent.timer = setTimeout(() => {
            if (this.hoverIntent !== intent) return;
            this._cancelHoverIntent();
            if (intent.generation !== this.generation || !anchorEl.isConnected || document.hidden ||
                !anchorEl.matches(':hover') || this._clickMode || this.imageState?.pending || this.quickFilterState?.pending ||
                this._hasFocus(this.card) || this._hasFocus(this.currentAnchor)) {
                this.hideSoon();
                return;
            }
            // show() is the only place that requests rich account metadata, so
            // a brief pass over a badge does not trigger another account lookup.
            this.show(anchorEl, intent.options);
        }, HOVER_INTENT_MS);
        // These listeners exist only while opening is pending, including when
        // there is no visible card yet. Escape never consumes X's own key event.
        document.addEventListener('keydown', this._handleHoverIntentCancel, true);
        document.addEventListener('pointerdown', this._handleHoverIntentCancel, true);
        document.addEventListener('visibilitychange', this._handleHoverIntentCancel);
        window.addEventListener('scroll', this._handleHoverIntentCancel, true);
        window.addEventListener('resize', this._handleHoverIntentCancel, true);
        window.addEventListener('blur', this._handleHoverIntentCancel);
        intent.root?.addEventListener('scroll', this._handleHoverIntentCancel, true);
    }

    _cancelHoverIntent(anchorEl = null) {
        const intent = this.hoverIntent;
        if (!intent || (anchorEl && intent.anchor !== anchorEl)) return;
        clearTimeout(intent.timer);
        this.hoverIntent = null;
        document.removeEventListener('keydown', this._handleHoverIntentCancel, true);
        document.removeEventListener('pointerdown', this._handleHoverIntentCancel, true);
        document.removeEventListener('visibilitychange', this._handleHoverIntentCancel);
        window.removeEventListener('scroll', this._handleHoverIntentCancel, true);
        window.removeEventListener('resize', this._handleHoverIntentCancel, true);
        window.removeEventListener('blur', this._handleHoverIntentCancel);
        intent.root?.removeEventListener('scroll', this._handleHoverIntentCancel, true);
    }

    _handleHoverIntentCancel(event) {
        if (!this.hoverIntent) return;
        if (event?.type === 'keydown' && event.key !== 'Escape') return;
        if (event?.type === 'visibilitychange' && !document.hidden) return;
        this._cancelHoverIntent();
        if (this.card?.classList.contains('x-posed-hovercard-visible')) this.hideSoon();
    }

    _clearHideTimeout() {
        if (!this.hideTimeout) return;
        clearTimeout(this.hideTimeout);
        this.hideTimeout = null;
    }

    _knownBadgeInfo(info, getInfo) {
        try {
            const latest = getInfo?.();
            if (latest && typeof latest === 'object' && !Array.isArray(latest)) return mergeHovercardInfo(latest, info);
        } catch { /* A detached badge can still use its original snapshot. */ }
        return info || {};
    }

    _isFreshKnownInfo(known, cached, now = Date.now()) {
        if (!known.complete || known.observedAt === null) return false;
        if (now - known.observedAt < this.cacheTtlMs) return true;
        // A successful revalidation may return the original RAM observation.
        // Rate-limit repeated IPC, without making that observation younger or
        // extending its hard expiry. Partial/unknown data never gets a receipt.
        return Number.isFinite(cached?.checkedAt) && cached.checkedAt > 0 && cached.checkedAt <= now &&
            now - cached.checkedAt < this.cacheTtlMs && sameMetadataSnapshot(cached.data, known.info);
    }

    /**
     * Open the account card for a badge. `demo` (the setup guide's sample account)
     * shows the supplied snapshot as-is: no lookup, no expiry, no shared cache entry.
     * Always Show and the quick filters look as on X, read state from
     * `demoCard.getState()`, never save, and report taps to `demoCard.onAction`.
     */
    show(anchorEl, { screenName, displayName = '', displayNamePresentation = null, info, getInfo = null, csrfToken = null, clickToOpen = false, demo = false, demoCard = null }) {
        this._cancelHoverIntent();
        if (!anchorEl || !anchorEl.isConnected) return;

        // Click-opened cards must not close on mouseleave. The reader deliberately
        // opened this one and expects it to stay until they dismiss it.
        const useClick = TOUCH || clickToOpen;

        this._clearHideTimeout();

        if (this.currentAnchor === anchorEl && this.card?.classList.contains('x-posed-hovercard-visible') &&
            !useClick) return;
        this._disposeImageState();
        this._disposeQuickFilters();
        this.actionTooltip?.dispose();
        this.actionTooltip = null;
        this.currentAnchor?.querySelector('.x-badge-details')?.setAttribute('aria-expanded', 'false');
        this.currentAnchor = anchorEl;
        this._clickMode = useClick;
        anchorEl.querySelector('.x-badge-details')?.setAttribute('aria-expanded', 'true');
        this.currentScreenName = String(screenName || '').toLowerCase();
        const viewId = ++this.viewId;
        // The setup guide's sample card shows every control as on X; a guard turns their taps into hints.
        this._demo = demo ? { onAction: typeof demoCard?.onAction === 'function' ? demoCard.onAction : null } : null;
        this.allowlistState = this._createAllowlistState(this.currentScreenName, viewId);
        if (demo && this.allowlistState) {
            // The reader's real Always Show state, read from the guide's own snapshot.
            const allowed = demoCard?.getState?.()?.allowedUsers;
            Object.assign(this.allowlistState, { allowed: Array.isArray(allowed) && allowed.includes(this.currentScreenName), pending: false });
            this._renderAllowlist(this.allowlistState);
        }
        this.imageState = this._createImageState(this.currentScreenName, viewId);
        // Seed the header from the name already visible on X. Keep this local to
        // the card view so enrichment cannot replace it with a handle or a stale
        // cached name, and never write observed DOM text into the account cache.
        const headerName = displayName;
        const presentation = resolveDisplayNamePresentation(displayNamePresentation);
        const key = this.currentScreenName;
        const cached = demo ? null : this.hoverCache.get(key);
        const known = demo ? { info, complete: true, observedAt: null }
            : selectKnownHovercardInfo(this._knownBadgeInfo(info, getInfo), cached);
        const fresh = demo || this._isFreshKnownInfo(known, cached);
        this.quickFilterState = demo ? this._createDemoQuickFilters(key, known.info, demoCard)
            : this._createQuickFilters(key, known.info, viewId);
        if (known.complete && !demo) {
            this.hoverCache.set(key, { data: known.info, fetchedAt: cached?.fetchedAt || Date.now(),
                checkedAt: sameMetadataSnapshot(cached?.data, known.info) ? cached?.checkedAt : undefined });
        }

        // Resolve the latest badge and warm cache synchronously, before the
        // first paint. Complete-but-soft-stale details refresh quietly below.
        this.card = buildCardContent({
            screenName, displayName: headerName, displayNamePresentation: presentation, info: known.info, loading: !known.complete,
            avatar: resolveCardAvatar({ anchor: anchorEl, screenName, info: known.info, profile: getProfile(screenName) }),
            allowlistControl: this.allowlistState?.element, allowlistStatus: this.allowlistState?.status, imageControl: this.imageState,
            quickFilterControl: this.quickFilterState, onClose: this._handleClose
        });
        this._guardDemoCard(this.card);
        this.card.classList.add('x-posed-hovercard-visible');
        this.actionTooltip = createCardTooltip(this.card);
        this.syncFilters();
        positionCard(this.card, anchorEl);
        if (this.allowlistState && !demo) this._loadAllowlist(this.allowlistState);

        // Keep the original short freshness window, measured from observation
        // rather than copying partial data into another cache. No pre-hover RPC.
        if (!fresh) {
            this._fetchAndUpdate(anchorEl, screenName, csrfToken, known.info, viewId, headerName, presentation, getInfo).catch(() => {});
        }
        if (!demo) syncBadgeInfo(screenName, known.info, info);

        // Keep visible if hovering card in hover mode.
        this.card.removeEventListener('mouseenter', this._handleCardEnter);
        this.card.removeEventListener('mouseleave', this._handleCardLeave);
        this.card.removeEventListener('focusin', this._handleCardEnter);
        this.card.removeEventListener('focusout', this._handleFocusOut);
        this.card.addEventListener('focusin', this._handleCardEnter);
        this.card.addEventListener('focusout', this._handleFocusOut);
        if (!useClick) {
            this.card.addEventListener('mouseenter', this._handleCardEnter);
            this.card.addEventListener('mouseleave', this._handleCardLeave);
        }

        // Reposition on scroll/resize while visible
        this._setAnchorRoot(this._shadowRoot(anchorEl));
        window.addEventListener('scroll', this._handleScroll, true);
        window.addEventListener('resize', this._handleScroll, true);
        document.addEventListener('keydown', this._handleKeyDown, true);

        // Outside presses dismiss both pinned and hover-opened cards, including
        // a hover card kept open while one of its controls has keyboard focus.
        document.addEventListener('pointerdown', this._handleOutsideTap, true);
    }

    hideSoon(delayMs = 120) {
        if (this.hoverIntent || this._clickMode || this.imageState?.pending || this.quickFilterState?.pending ||
            this._hasFocus(this.card) || this._hasFocus(this.currentAnchor)) return;
        if (this.hideTimeout) clearTimeout(this.hideTimeout);
        this.hideTimeout = setTimeout(() => this.hide(), delayMs);
    }

    hide() {
        this._cancelHoverIntent();
        this.actionTooltip?.dispose();
        this.actionTooltip = null;
        this._disposeImageState();
        this._disposeQuickFilters();
        this._clearHideTimeout();
        this._setAnchorRoot(null);

        if (this._repositionRafId !== null) {
            cancelAnimationFrame(this._repositionRafId);
            this._repositionRafId = null;
        }

        if (this.card) {
            this.card.classList.remove('x-posed-hovercard-visible');
            this.card.replaceChildren();
        }

        this.currentAnchor?.querySelector('.x-badge-details')?.setAttribute('aria-expanded', 'false');
        this.currentAnchor = null;
        this._clickMode = false;
        this.currentScreenName = '';
        this.allowlistState = null;
        this.viewId++;
        window.removeEventListener('scroll', this._handleScroll, true);
        window.removeEventListener('resize', this._handleScroll, true);
        document.removeEventListener('pointerdown', this._handleOutsideTap, true);
        document.removeEventListener('keydown', this._handleKeyDown, true);
    }

    _handleClose() {
        const detailsButton = this.currentAnchor?.querySelector('.x-badge-details');
        const returnFocus = this._hasFocus(this.card);
        this.hide();
        if (returnFocus && detailsButton?.isConnected) detailsButton.focus({ preventScroll: true });
    }

    /** Retain an open view when authoritative information rebuilds its badge. */
    replaceAnchor(previous, replacement, focusSelector = null) {
        this._cancelHoverIntent(previous);
        if (!previous || this.currentAnchor !== previous) return;
        const author = (replacement?.closest('[data-x-screen-name]')?.dataset.xScreenName ||
            replacement?.closest('[data-x-chat-handle]')?.dataset.xChatHandle)?.toLowerCase();
        if (!replacement?.isConnected || author !== this.currentScreenName) {
            this.hide();
            return;
        }
        previous.querySelector('.x-badge-details')?.setAttribute('aria-expanded', 'false');
        this.currentAnchor = replacement;
        this._setAnchorRoot(this._shadowRoot(replacement));
        replacement.querySelector('.x-badge-details')?.setAttribute('aria-expanded', 'true');
        this._clearHideTimeout();
        if (focusSelector) replacement.querySelector(focusSelector)?.focus({ preventScroll: true });
        positionCard(this.card, replacement);
    }

    _handleKeyDown(event) {
        if (event.key !== 'Escape' || !this.card?.classList.contains('x-posed-hovercard-visible')) return;
        if (this.actionTooltip?.dismiss()) {
            if (this._hasFocus(this.card) || this._hasFocus(this.currentAnchor)) {
                event.preventDefault();
                event.stopPropagation();
            }
            return;
        }
        if (this.card.querySelector('.x-posed-warning-why[aria-expanded="true"]')) {
            setLocationWarningHelp(this.card, false);
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        // A pointer-opened card must not consume Escape intended for an X
        // input or another dialog. Keyboard interaction inside our own card or
        // badge still closes it and restores focus without dismissing X too.
        if (this._hasFocus(this.card) || this._hasFocus(this.currentAnchor)) {
            event.preventDefault();
            event.stopPropagation();
        }
        this._handleClose();
    }

    _handleCardEnter() {
        this._cancelHoverIntent();
        this._clearHideTimeout();
    }

    _handleCardLeave() {
        this.hideSoon(120);
    }

    _handleFocusOut() {
        // A disappearing metadata row or a new account view can move focus.
        // Let that update finish before deciding the reader left the card.
        const generation = this.generation;
        const viewId = this.viewId;
        queueMicrotask(() => {
            if (this.generation !== generation || this.viewId !== viewId) return;
            if (!this.card?.classList.contains('x-posed-hovercard-visible')) return;
            if (!this._hasFocus(this.card) && !this._hasFocus(this.currentAnchor)) this.hideSoon();
        });
    }

    _handleOutsideTap(e) {
        if (!this.card) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        const t = path[0] || e.target;
        if (this.card.contains(t) || path.includes(this.card)) {
            if (!t.closest?.('.x-posed-warning-why, .x-posed-warning-help')) setLocationWarningHelp(this.card, false);
            return;
        }
        if (this.currentAnchor && (this.currentAnchor.contains(t) || path.includes(this.currentAnchor))) return;
        this.hide();
    }

    _isCurrentView(anchorEl, screenName, viewId) {
        return this.viewId === viewId && this.currentAnchor === anchorEl &&
            this.currentScreenName === String(screenName || '').toLowerCase() &&
            anchorEl?.isConnected && this.card?.classList.contains('x-posed-hovercard-visible');
    }

    _isCurrentAllowlist(state) {
        return state.generation === this.generation && this.allowlistState === state &&
            this._isCurrentView(this.currentAnchor, state.handle, state.viewId) &&
            this.card.contains(state.element);
    }

    _isCurrentImageState(state) {
        return this.imageState === state && state.generation === this.generation &&
            this._isCurrentView(this.currentAnchor, state.handle, state.viewId) &&
            this.card.contains(state.element);
    }

    _createImageState(handle, viewId) {
        const element = createEl('div', 'x-posed-export-actions x-posed-footer-section');
        element.setAttribute('role', 'group');
        const heading = createEl('div', 'x-posed-footer-section-heading', 'Card');
        heading.id = 'x-posed-card-image-heading';
        element.setAttribute('aria-labelledby', heading.id);
        const controls = createEl('div', 'x-posed-footer-section-controls');
        element.append(heading, controls);
        const status = createEl('div', 'x-posed-export-status');
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        status.hidden = true;
        const state = { handle, viewId, generation: this.generation, element, status,
            buttons: [], pending: false, controller: null, resetTimer: null, success: '', message: '', error: false };
        for (const action of ['copy', 'save']) {
            const button = createEl('button', 'x-posed-export-button x-posed-card-action');
            button.type = 'button';
            button.dataset.action = action;
            const icon = createEl('span', 'x-posed-card-action-icon');
            icon.setAttribute('aria-hidden', 'true');
            button.append(icon, createEl('span', 'x-posed-card-action-label', action === 'copy' ? 'Copy' : 'Save'));
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                this._exportImage(state, action);
            });
            state.buttons.push(button);
            controls.appendChild(button);
        }
        this._renderImageState(state);
        return state;
    }

    _renderImageState(state) {
        for (const button of state.buttons) {
            const action = button.dataset.action;
            const success = state.success === action;
            const label = action === 'copy' ? 'Copy card as an image' : 'Save card as an image';
            button.setAttribute('aria-label', label);
            button.removeAttribute('title');
            button.dataset.xTooltipHeading = success ? (action === 'copy' ? 'Card copied' : 'Download started')
                : action === 'copy' ? 'Copy account card' : 'Save account card';
            button.dataset.xTooltipDescription = action === 'copy'
                ? 'Copies this card as an image. Paste it into a message, post or document.'
                : 'Downloads this card as an image so you can keep it or share it later.';
            // Keep keyboard focus while busy. The handler guards repeat activation.
            button.setAttribute('aria-disabled', String(state.pending));
            button.setAttribute('aria-busy', String(state.pending));
            button.classList.toggle('x-posed-export-button--success', success);
            button.querySelector('.x-posed-card-action-icon').replaceChildren(
                dialogIcon(success ? 'check' : action === 'copy' ? 'copy' : 'download', 18));
        }
        state.status.textContent = state.message;
        state.status.hidden = !state.message;
        state.status.classList.toggle('x-posed-export-status--error', state.error);
        if (this._isCurrentImageState(state)) positionCard(this.card, this.currentAnchor);
    }

    _exportImage(state, action) {
        if (!this._isCurrentImageState(state) || state.pending) return;
        if (state.resetTimer) clearTimeout(state.resetTimer);
        state.resetTimer = null;
        state.success = '';
        state.error = false;
        if (action === 'copy' && (!navigator.clipboard?.write || !window.ClipboardItem)) {
            state.error = true;
            state.message = 'Image copying is unavailable here. Use Save instead.';
            this._renderImageState(state);
            return;
        }
        const controller = new AbortController();
        state.controller = controller;
        state.pending = true;
        state.message = 'Creating card image…';
        let png;
        let transfer;
        try {
            // Snapshot immediately and initiate write in this click handler. Passing
            // the PNG promise preserves activation while artwork is rasterized.
            png = createHovercardPng(this.card, { signal: controller.signal }).then(blob => {
                // Check again at Blob delivery, not just at snapshot time. A
                // closed/replaced card must not finish a pending clipboard job.
                if (!this._isCurrentImageState(state) || controller.signal.aborted) {
                    throw new DOMException('Account card image was cancelled.', 'AbortError');
                }
                return blob;
            });
            transfer = action === 'copy'
                ? navigator.clipboard.write([new window.ClipboardItem({ 'image/png': png })])
                : png.then(blob => {
                    if (!this._isCurrentImageState(state) || controller.signal.aborted) return;
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `x-posed-${state.handle.replace(/[^a-z0-9_]/g, '') || 'account'}-card.png`;
                    document.body.appendChild(link);
                    try { link.click(); }
                    finally {
                        link.remove();
                        // Give the browser time to start its download before revoking.
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }
                });
        } catch (error) {
            transfer = Promise.reject(error);
            png ||= Promise.resolve();
        }
        this._renderImageState(state);
        Promise.all([png, transfer]).then(() => {
            if (!this._isCurrentImageState(state) || controller.signal.aborted) return;
            state.success = action;
            state.message = action === 'copy' ? 'Card copied. Paste it wherever images are supported.' : 'Card download started.';
            state.resetTimer = setTimeout(() => {
                if (!this._isCurrentImageState(state)) return;
                state.resetTimer = null;
                state.success = '';
                state.message = '';
                this._renderImageState(state);
            }, 3500);
        }).catch(error => {
            controller.abort();
            if (!this._isCurrentImageState(state) || error?.name === 'AbortError') return;
            state.error = true;
            state.message = action === 'copy'
                ? 'Couldn’t copy the image. Use Save, or try copying again.'
                : 'Couldn’t create the image. Please try again.';
        }).finally(() => {
            if (!this._isCurrentImageState(state)) return;
            state.pending = false;
            state.controller = null;
            this._renderImageState(state);
        });
    }

    _disposeImageState() {
        const state = this.imageState;
        this.imageState = null;
        if (!state) return;
        state.controller?.abort();
        if (state.resetTimer) clearTimeout(state.resetTimer);
    }

    _createAllowlistState(handle, viewId) {
        if (!/^[a-z0-9_]{1,15}$/.test(handle)) return null;
        const element = createEl('div', 'x-posed-allowlist-control');
        const button = createEl('button', 'x-posed-allowlist-button');
        button.type = 'button';
        const status = createEl('div', 'x-posed-allowlist-status');
        status.setAttribute('aria-live', 'polite');
        element.appendChild(button);
        const state = { handle, viewId, generation: this.generation, element, button, status,
            allowed: null, pending: true, error: '', message: '' };
        this._renderAllowlist(state);
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (!this._isCurrentAllowlist(state) || state.pending) return;
            if (state.allowed === null) this._loadAllowlist(state);
            else this._setAllowedUser(state);
        });
        return state;
    }

    _renderAllowlist(state) {
        const { button, status, handle, allowed, pending } = state;
        // Keep a focused header action in the tab order while its write settles.
        // The click handler already guards pending operations.
        button.setAttribute('aria-disabled', String(pending));
        button.setAttribute('aria-busy', String(pending));
        button.setAttribute('aria-pressed', String(allowed === true));
        const action = pending && allowed !== null ? 'Saving Always Show'
            : state.error && allowed === null ? 'Retry Always Show'
                : allowed ? 'Remove Always Show' : 'Always show';
        button.replaceChildren(dialogIcon('shield', 16));
        button.setAttribute('aria-label', `Always show @${handle}. ${action}${pending ? '…' : '.'}`);
        button.removeAttribute('title');
        button.dataset.xTooltipHeading = allowed ? 'Let filters apply again' : 'Always show this account';
        button.dataset.xTooltipDescription = allowed
            ? `Removes the exception for @${handle}. Your saved filters can match this account again.`
            : `Keeps @${handle} visible, even when the account matches one of your filters.`;
        if (state.error && allowed === null) {
            button.dataset.xTooltipHeading = 'Couldn’t check Always Show';
            button.dataset.xTooltipDescription = 'Select this button to try again.';
        }
        status.textContent = state.error || state.message || (pending && allowed === null ? 'Checking Always Show…' : '');
        status.hidden = !status.textContent;
        status.setAttribute('role', state.error ? 'alert' : 'status');
        status.classList.toggle('x-posed-allowlist-error', !!state.error);
        if (this._isCurrentAllowlist(state)) this.syncFilters();
        if (this._isCurrentAllowlist(state)) positionCard(this.card, this.currentAnchor);
    }

    async _loadAllowlist(state) {
        // Demo cards (the setup guide) never read or write Always Show, guard or not.
        if (this._demo || !this._isCurrentAllowlist(state)) return;
        state.pending = true;
        state.error = '';
        state.message = '';
        this._renderAllowlist(state);
        try {
            // Reopening this account while its previous card is still saving must
            // read membership after that write, otherwise the new card sees old state.
            const pendingWrite = this.allowlistWrites.get(state.handle);
            if (pendingWrite) {
                try { await pendingWrite; } catch { /* Read the actual state after a failed write too. */ }
                if (!this._isCurrentAllowlist(state)) return;
            }
            const send = this.filterContext?.sendMessage || (message => browserAPI.runtime.sendMessage(message));
            const response = await send({ type: MESSAGE_TYPES.GET_ALLOWED_USERS });
            if (!this._isCurrentAllowlist(state)) return;
            if (!response?.success || !Array.isArray(response.data)) throw new Error('Allowlist unavailable');
            state.allowed = response.data.some(handle => typeof handle === 'string' && handle.toLowerCase() === state.handle);
        } catch {
            if (!this._isCurrentAllowlist(state)) return;
            state.error = 'Couldn’t load Always Show. Try again.';
        } finally {
            if (this._isCurrentAllowlist(state)) {
                state.pending = false;
                this._renderAllowlist(state);
            }
        }
    }

    async _setAllowedUser(state) {
        if (this._demo || !this._isCurrentAllowlist(state) || state.pending || state.allowed === null) return;
        const shouldAllow = !state.allowed;
        state.pending = true;
        state.error = '';
        state.message = '';
        this._renderAllowlist(state);
        try {
            // Send an explicit operation for the captured handle. Never replace the list:
            // another tab may have edited it since this card's initial membership check.
            const send = this.filterContext?.sendMessage || (message => browserAPI.runtime.sendMessage(message));
            const write = send({
                type: MESSAGE_TYPES.SET_ALLOWED_USERS,
                payload: { action: shouldAllow ? 'add' : 'remove', username: state.handle }
            });
            this.allowlistWrites.set(state.handle, write);
            const response = await write.finally(() => {
                if (state.generation === this.generation && this.allowlistWrites.get(state.handle) === write) {
                    this.allowlistWrites.delete(state.handle);
                }
            });
            if (!this._isCurrentAllowlist(state)) return;
            if (!response?.success || !Array.isArray(response.data)) throw new Error('Allowlist update failed');
            const confirmed = response.data.some(handle => typeof handle === 'string' && handle.toLowerCase() === state.handle);
            if (confirmed !== shouldAllow) throw new Error('Allowlist update not confirmed');
            state.allowed = confirmed;
            state.message = confirmed ? `Always showing @${state.handle}.` : `Filters apply to @${state.handle} again.`;
        } catch {
            if (!this._isCurrentAllowlist(state)) return;
            state.error = 'Couldn’t update Always Show. Try again.';
        } finally {
            if (this._isCurrentAllowlist(state)) {
                state.pending = false;
                this._renderAllowlist(state);
            }
        }
    }

    async _fetchAndUpdate(anchorEl, screenName, csrfToken, initialInfo = {}, viewId = this.viewId, displayName = '', displayNamePresentation = null, getInfo = null) {
        const generation = this.generation;
        const key = String(screenName || '').toLowerCase();
        if (!key) return;
        const fallbackName = initialInfo?.meta?.name || '';

        if (!this.inFlight.has(key)) {
            const context = this.filterContext;
            const send = context?.sendMessage || (message => browserAPI.runtime.sendMessage(message));
            const p = send({
                type: MESSAGE_TYPES.FETCH_HOVERCARD_INFO,
                payload: { screenName, csrfToken }
            })
                .then(async result => {
                    if (result?.code !== 'PAGE_CONTEXT_REQUIRED' || !context?.fetchUserInfoViaPage) return result;
                    const page = await context.fetchUserInfoViaPage(screenName, { fullMetadata: true });
                    if (generation !== this.generation) return { success: false, code: 'CANCELLED' };
                    if (!page?.success || !page.data) return page;
                    const data = { ...page.data, timestamp: Date.now(), fromCloud: false };
                    await send({ type: MESSAGE_TYPES.SET_CACHE, payload: { screenName, data, fromPage: true } });
                    return { success: true, data, source: 'page' };
                })
                .catch(() => ({ success: false, error: 'Couldn’t load account details. Try opening them again.' }))
                .finally(() => {
                    if (this.generation === generation && this.inFlight.get(key) === p) this.inFlight.delete(key);
                });
            this.inFlight.set(key, p);
        }

        const response = await this.inFlight.get(key);
        // Requests cannot be cancelled through runtime messaging. Ignore every
        // local effect when a pagehide/teardown has ended their owning session.
        if (this.generation !== generation) return;
        const known = selectKnownHovercardInfo(this._knownBadgeInfo(initialInfo, getInfo), this.hoverCache.get(key));

        if (!response?.success || !response.data) {
            const msg = describeHovercardError(response);
            if (this._isCurrentView(anchorEl, screenName, viewId)) {
                this.card = buildCardContent({
                    screenName, displayName, displayNamePresentation, info: known.info, loading: false,
                    avatar: resolveCardAvatar({ anchor: anchorEl, screenName, info: known.info, profile: getProfile(screenName) }),
                    errorText: known.complete ? '' : msg, onClose: this._handleClose, update: true
                });
                this.card.classList.add('x-posed-hovercard-visible');
                this.quickFilterState?.updateInfo(known.info);
                positionCard(this.card, anchorEl);
            }
            return;
        }

        const selected = selectKnownHovercardInfo(mergeHovercardInfo(response.data, known.info), null);
        const fresh = selected.info;
        this.hoverCache.set(key, { data: fresh, fetchedAt: Date.now(),
            checkedAt: hasUsableMetadata(response.data) && selected.complete && sameMetadataSnapshot(response.data, fresh)
                ? Date.now() : undefined });

        // Issue #23: the badge may have rendered from a stale cloud-cache snapshot (cloud
        // entries carry no `meta`, so this hover forced a live, authoritative fetch). If the
        // live location/device or accuracy disagree with what the badge was given, tell the content
        // layer to retain both signals AND rich metadata for other visible badges.
        // Metadata-only enrichment updates their snapshots without replacing DOM.
        syncBadgeInfo(screenName, fresh, known.info);

        if (this._isCurrentView(anchorEl, screenName, viewId)) {
            this.card = buildCardContent({
                screenName, displayName, displayNamePresentation, fallbackName, info: fresh, loading: false,
                avatar: resolveCardAvatar({ anchor: anchorEl, screenName, info: fresh, profile: getProfile(screenName) }),
                onClose: this._handleClose, update: true
            });
            this.card.classList.add('x-posed-hovercard-visible');
            this.quickFilterState?.updateInfo(fresh);
            positionCard(this.card, anchorEl);
        }
    }

    _handleScroll(event) {
        if (event?.target?.closest?.('.x-posed-warning-help')) return;
        setLocationWarningHelp(this.card, false);
        // Coalesce bursts of capture-phase scroll/resize events into one rAF so
        // we don't call getBoundingClientRect()/reposition on every tick.
        if (this._repositionRafId !== null) return;
        this._repositionRafId = requestAnimationFrame(() => {
            this._repositionRafId = null;
            if (!this.card || !this.currentAnchor || !this.currentAnchor.isConnected) {
                this.hide();
                return;
            }
            positionCard(this.card, this.currentAnchor);
        });
    }

    /**
     * Tear down all listeners, timers, pending rAF and cached state. Idempotent.
     * Registered with the content-script cleanup so SPA navigations/unloads
     * don't leak the hovercard's global scroll/resize listeners or its cache.
     */
    teardown() {
        this.generation++;
        this.hide();
        this.hoverCache.clear();
        this.inFlight.clear();
        this.allowlistWrites.clear();
        this.quickFilterWrites.clear();
        this.filterContext = null;

        const card = document.getElementById(CARD_ID);
        if (card) card.remove();
        this.card = null;
    }
}

export const hovercard = new HovercardController();
