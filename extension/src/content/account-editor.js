/** Account rule switches, presets, validation and specific-account controls. */
import { createElement } from '../shared/utils.js';
import { isAccountCountThreshold } from '../shared/account-counts.js';
import { dialogIcon as glyph } from './dialog-icons.js';
import { el, button } from './dialog-elements.js';
import { ACCOUNT_RULES, countFormat, metricFor, parseRuleNumber } from './filter-catalog.js';

export function renderAccounts({
    settings, pending, drafts, findById, changeSettings, navigate, render, renderTextEditor, renderClear
}) {
    function renderAccountRule(metric) {
        const { key } = metric;
        const details = ACCOUNT_RULES[key];
        const busy = pending.has('settings');
        const saved = isAccountCountThreshold(settings[key], metric.max) && settings[key] > 0 ? settings[key] : 0;
        const row = el('div', `xp-g-rule${saved ? ' is-on' : ''}`);
        row.dataset.ruleKey = key;
        const head = el('div', 'xp-g-rule-head');
        const text = el('div', 'xp-g-rule-text');
        const label = el('label', '', metric.label);
        label.htmlFor = `x-g-rule-${key}`;
        const hint = el('p', '', saved ? details.summary(saved) : details.hint);
        hint.id = `x-g-rule-${key}-hint`;
        text.append(label, hint);
        const toggle = createElement('input', {
            id: label.htmlFor, type: 'checkbox', className: 'xp-g-switch', role: 'switch', 'aria-describedby': hint.id
        });
        toggle.checked = saved > 0;
        toggle.disabled = busy;
        toggle.addEventListener('change', () => {
            if (!toggle.checked) {
                // Switching the rule back on during this visit brings back its number.
                if (!metric.flag) drafts[key] ??= countFormat.format(saved);
                changeSettings({ [key]: 0 });
                return;
            }
            const typed = parseRuleNumber(drafts[key], metric);
            delete drafts[key];
            changeSettings({ [key]: metric.flag ? 1 : typed ?? metric.suggested });
        });
        head.append(glyph(details.icon, 20), text, toggle);
        row.append(head);
        if (saved && !metric.flag) row.append(renderRuleValue(metric, details, saved, busy));
        if (saved && metric.requiresProfile && settings.profileEnrichment === false) {
            const notice = el('p', 'xp-g-notice warning xp-g-rule-notice');
            const enable = button('Turn on in Behavior', () => {
                navigate('behavior');
                findById('x-g-behavior-profileEnrichment')?.focus({ preventScroll: true });
            }, 'xp-g-inline-link');
            enable.id = `x-g-rule-enable-profile-${key}`;
            notice.append(el('span', '', 'Inactive while profile details are off.'), enable);
            row.append(notice);
        }
        return row;
    }

    /** The number of an active rule: presets save at once, a typed number with Enter or Save. */
    function renderRuleValue(metric, details, saved, busy) {
        const { key } = metric;
        const form = el('form', 'xp-g-rule-value');
        const inputId = `x-g-rule-value-${key}`;
        const raw = drafts[key] ?? countFormat.format(saved);
        const parsed = parseRuleNumber(raw, metric);
        const invalid = Boolean(raw.trim()) && parsed === undefined;
        const changed = parsed !== undefined && parsed !== saved;
        const line = el('div', 'xp-g-rule-input');
        const label = el('label', '', details.input.before);
        label.htmlFor = inputId;
        const input = createElement('input', {
            id: inputId, type: 'text', inputmode: 'numeric', className: 'xp-g-input', autocomplete: 'off',
            'aria-describedby': `${inputId}-error`
        });
        input.value = raw;
        input.disabled = busy;
        input.setAttribute('aria-invalid', String(invalid));
        input.addEventListener('input', event => { drafts[key] = input.value; if (!event.isComposing) render(); });
        input.addEventListener('compositionend', () => { drafts[key] = input.value; render(); });
        line.append(label, input, el('span', 'xp-g-rule-unit', details.input.after(parsed ?? saved)));
        if (changed) {
            const save = button('Save', () => form.requestSubmit(), 'xp-g-button primary');
            save.id = `x-g-rule-save-${key}`;
            save.disabled = busy;
            line.append(save);
        }
        form.append(line);
        if (metric.presets.length) {
            const presets = createElement('div', { className: 'xp-g-segmented xp-g-rule-presets', role: 'group', 'aria-label': `${metric.label} presets` });
            for (const value of metric.presets) {
                const preset = button(details.preset?.(value) ?? countFormat.format(value), () => {
                    delete drafts[key];
                    if (value === saved) render(); else changeSettings({ [key]: value });
                });
                preset.id = `x-g-rule-preset-${key}-${value}`;
                preset.setAttribute('aria-pressed', String(!changed && !invalid && saved === value));
                preset.disabled = busy;
                presets.append(preset);
            }
            form.append(presets);
        }
        const error = el('p', 'xp-g-notice error', !invalid ? ''
            : metric.max < Number.MAX_SAFE_INTEGER ? `Enter a whole number from 1 to ${countFormat.format(metric.max)}.` : 'Enter a whole number of 1 or more.');
        error.id = `${inputId}-error`;
        form.append(error);
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (busy || !changed) return;
            const submitted = drafts[key];
            const response = await changeSettings({ [key]: parsed });
            if (response.success && drafts[key] === submitted) { delete drafts[key]; render(); }
        });
        return form;
    }

    const container = el('div', 'xp-g-accounts');
    const section = (id, titleText, hintText) => {
        const result = el('section', 'xp-g-account-section');
        result.setAttribute('aria-labelledby', id);
        const heading = el('div', 'xp-g-section-heading');
        const title = el('h3', '', titleText);
        title.id = id;
        heading.append(title, el('p', '', hintText));
        result.append(heading);
        return result;
    };
    const rules = section('x-g-account-rules-title', 'Account rules', 'Turn on as many as you like. Each rule matches on its own.');
    const list = el('div', 'xp-g-rule-list');
    for (const key of Object.keys(ACCOUNT_RULES)) list.append(renderAccountRule(metricFor(key)));
    rules.append(list, el('p', 'xp-g-help xp-g-rule-note',
        'Rules use details X already sends, so they make no extra requests. Accounts whose details aren’t known yet are never filtered.'));
    const specific = section('x-g-specific-accounts-title', 'Specific accounts', 'Filter exact accounts by their permanent User ID.');
    specific.append(renderTextEditor('accounts'), renderClear('accounts'));
    container.append(rules, specific);
    return container;
}
