/**
 * Link to the setup guide that carries the opener's profile context, the same
 * way the popup opens Settings, so the guide edits the profile that X tab uses.
 */
export function guideUrl(api, context = {}) {
    const url = new URL(api.runtime.getURL('welcome/welcome.html'));
    if (context?.accountId) url.searchParams.set('accountId', context.accountId);
    if (context?.profileId) url.searchParams.set('profileId', context.profileId);
    return url.href;
}
