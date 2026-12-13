import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES } from '../shared/constants.js';
import { hasNewerObservation } from '../shared/account-metadata.js';
import { createChatBadges } from './chat-badges.js';
import { createChatStyles } from './chat-styles.js';
import { captureDisplayName } from './display-name.js';
import { effectiveCountry, userInfoCache } from './observer.js';
import { createBadge, updateBadgeInfo } from './ui.js';
import { hovercard } from './hovercard.js';

/** Keep chat rendering and late lookup replies tied to the active profile. */
export function createChatSession(current, client, { getSettings, isEnabled, getToken, sendMessage, fetchUserInfoViaPage, debug }) {
    return createChatBadges({
        getSettings,
        getKnownInfo: name => userInfoCache.get(name),
        lookupInfo: async screenName => {
            const generation = client.state.generation;
            let response = await sendMessage({ type: MESSAGE_TYPES.FETCH_USER_INFO, payload: { screenName, csrfToken: getToken() } });
            if (current.disposed || !isEnabled() || generation !== client.state.generation) return null;
            if (['UNAUTHORIZED', 'NO_HEADERS', 'PAGE_CONTEXT_REQUIRED'].includes(response?.code)) {
                response = await fetchUserInfoViaPage(screenName, { fullMetadata: true });
                if (current.disposed || !isEnabled() || generation !== client.state.generation) return null;
                if (response?.success) {
                    response.data = { ...response.data, timestamp: Date.now(), fromCloud: false };
                    await sendMessage({ type: MESSAGE_TYPES.SET_CACHE, payload: { screenName, data: response.data, fromPage: true } });
                }
            }
            if (current.disposed || !isEnabled() || generation !== client.state.generation || !response?.success || !response.data) return null;
            const latest = userInfoCache.get(screenName);
            if (hasNewerObservation(latest, response.data)) return latest;
            userInfoCache.set(screenName, response.data);
            return response.data;
        },
        renderBadge: ({ owner, mount, name, screenName, displayName, info, settings: appearance }) => {
            createBadge(owner, screenName, info, true, appearance, debug, getToken(),
                effectiveCountry(info, appearance.flagFromDevice), displayName,
                captureDisplayName(name, displayName), { target: mount, ref: null });
        },
        updateBadge: updateBadgeInfo,
        isNewer: hasNewerObservation,
        prepareRoot: createChatStyles(current, browserAPI.runtime.getURL('styles/badges.css')),
        replaceAnchor: (previous, replacement) => hovercard.replaceAnchor(previous, replacement)
    });
}
