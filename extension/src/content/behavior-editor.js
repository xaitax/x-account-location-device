import { dialogIcon as glyph } from './dialog-icons.js';
import { el } from './dialog-elements.js';

export function renderBehavior(settings, settingSwitch) {
    const container = el('div', 'xp-g-behavior');

    function group(titleText, id) {
        const section = el('section', 'xp-g-behavior-section');
        const heading = el('h3', '', titleText); heading.id = id;
        section.setAttribute('aria-labelledby', id);
        const rows = el('div', 'xp-g-behavior-rows');
        section.append(heading, rows);
        container.append(section);
        return { section, rows };
    }

    const filtering = group('Post filtering', 'x-g-behavior-filtering');
    filtering.rows.append(settingSwitch('repliesOnly', 'Filter only replies in open threads',
        'All filters, including specific accounts, apply only to confirmed replies below the post you open. Home, Lists and the opened post stay visible. Reopen an existing thread to load its reply links.',
        { id: 'x-g-behavior-repliesOnly' }));
    filtering.rows.append(settingSwitch('highlightInLists', 'Highlight matching posts in Lists',
        'Use Highlight in curated X List feeds, even when your general setting is Hide. Home and other feeds keep your general setting.',
        { id: 'x-g-behavior-highlightInLists' }));
    filtering.rows.append(settingSwitch('hideRelatedPosts', 'Hide replies and quotes of filtered posts',
        'Hide whole replies and quotes of known filter matches, even in Highlight or Lists. Use Show post to reveal them.',
        { id: 'x-g-behavior-hideRelatedPosts' }));
    filtering.rows.append(settingSwitch('showVpnUsers', 'Filter accounts with location warnings',
        'Use the selected filter action when X marks a location as uncertain. This is not proof of VPN use.',
        { id: 'x-g-behavior-showVpnUsers', defaultValue: true, inverted: true }));
    filtering.rows.append(settingSwitch('locationFiltersVerifiedOnly', 'Limit location filters to verified accounts',
        'Country and region filters match only accounts with a blue, gold or grey checkmark. Your other filters still apply to every account.',
        { id: 'x-g-behavior-locationFiltersVerifiedOnly' }));

    const data = group('Data sources', 'x-g-behavior-data');
    data.rows.append(settingSwitch('flagFromDevice', 'Use device country when available',
        'Use the connected app’s country for flags and location filters. Otherwise, use account location.',
        { id: 'x-g-behavior-flagFromDevice' }));
    const profile = settingSwitch('profileEnrichment', 'Use profile details',
        'Use bios, links and activity counts X already loads. No extra requests.',
        { id: 'x-g-behavior-profileEnrichment', helpId: 'x-g-profile-help', defaultValue: true });
    data.rows.append(profile);
    if (settings.profileEnrichment === false) {
        const dependency = el('p', 'xp-g-behavior-dependency',
            'Following and Total posts filters need profile details. Name-digit filters still work.');
        dependency.id = 'x-g-profile-dependency';
        profile.querySelector('input').setAttribute('aria-describedby', 'x-g-profile-help x-g-profile-dependency');
        data.section.append(dependency);
    }

    const note = el('p', 'xp-g-behavior-note');
    const icon = glyph('infoCircle', 16); icon.setAttribute('aria-hidden', 'true');
    note.append(icon, el('span', '', 'Always Show takes priority. Outside replies-only mode, a direct account filter can hide a post you open.'));
    container.append(note);
    return container;
}
