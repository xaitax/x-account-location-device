import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES } from '../shared/constants.js';
import { dialogIcon } from '../content/dialog-icons.js';

export function createCloudSettings(elements, showSaveStatus) {
    let cloudEnabled = false;
    let generation = 0;
    let saving = false;

    elements.optCloudCache.addEventListener('change', async () => {
        const enabled = elements.optCloudCache.checked;
        saving = true;
        generation++;
        elements.optCloudCache.disabled = true;
        try {
            const response = await browserAPI.runtime.sendMessage({
                type: MESSAGE_TYPES.SET_CLOUD_CACHE_ENABLED, payload: { enabled }
            });
            if (!response?.success) throw new Error(response?.error || 'Save failed');
            cloudEnabled = enabled;
            showSaveStatus('Cloud preference saved');
            await loadCloudCacheStatus();
        } catch (error) {
            elements.optCloudCache.checked = cloudEnabled;
            showSaveStatus('Could not save the cloud preference. Please try again.', true);
        } finally {
            saving = false;
            elements.optCloudCache.disabled = false;
        }
    });

    elements.btnSyncToCloud.addEventListener('click', handleSyncToCloud);

    /**
     * Load cloud cache status
     */
    async function loadCloudCacheStatus(committedEnabled) {
        const request = ++generation;
        const retry = document.getElementById('cloud-status-retry');
        if (retry) retry.disabled = true;
        try {
            const response = await browserAPI.runtime.sendMessage({
                type: MESSAGE_TYPES.GET_CLOUD_CACHE_STATUS
            });

            if (request !== generation) return;
            if (!response?.success) throw new Error('Could not read cloud status');
            // A storage notification can precede the worker's in-memory update.
            // Its committed preference takes precedence over that older status reply.
            const enabled = typeof committedEnabled === 'boolean' ? committedEnabled : response.enabled;
            updateCloudCacheUI(enabled, response.configured, response.stats);
            retry?.remove();

            // Use the background's cached statistics. There is no cloud polling here.
            if (enabled && response.configured) {
                void fetchCloudServerStats(request);
            }
        } catch (error) {
            if (request !== generation) return;
            console.error('Failed to load cloud cache status:', error);
            elements.cloudStatusText.textContent = 'Could not load cloud status';
            elements.cloudStatusIndicator.className = 'status-indicator status-unconfigured';
            if (retry) retry.disabled = false;
            else {
                const button = document.createElement('button');
                button.id = 'cloud-status-retry';
                button.type = 'button';
                button.className = 'btn btn-secondary btn-small';
                button.textContent = 'Try again';
                button.addEventListener('click', () => { void loadCloudCacheStatus(); });
                document.getElementById('cloud-status').append(button);
            }
        }
    }

    /**
     * Fetch cloud server statistics (total entries)
     */
    async function fetchCloudServerStats(request) {
        try {
            const response = await browserAPI.runtime.sendMessage({
                type: MESSAGE_TYPES.GET_CLOUD_SERVER_STATS
            });

            if (request !== generation) return;
            if (response?.success && response.serverStats) {
                if (elements.cloudTotalEntries) {
                    const total = response.serverStats.totalEntries || 0;
                    // Exact number (no K/M abbreviation)
                    elements.cloudTotalEntries.textContent = Number(total).toLocaleString();
                }
            }
        } catch (error) {
            if (request !== generation) return;
            console.error('Failed to fetch cloud server stats:', error);
            if (elements.cloudTotalEntries) {
                elements.cloudTotalEntries.textContent = '-';
            }
        }
    }

    /**
     * Handle sync local cache to cloud
     */
    async function handleSyncToCloud() {
        const btn = elements.btnSyncToCloud;
        const status = elements.syncStatus;

        if (!btn || !status) return;

        // Disable button during sync
        btn.disabled = true;
        btn.textContent = 'Syncing...';
        status.textContent = '';
        status.className = 'sync-status';

        try {
            const response = await browserAPI.runtime.sendMessage({
                type: MESSAGE_TYPES.SYNC_LOCAL_TO_CLOUD
            });

            if (response?.success && response.result) {
                const { synced, skipped, errors } = response.result;
                status.textContent = `✓ Synced ${synced} entries${skipped > 0 ? `, ${skipped} skipped` : ''}${errors > 0 ? `, ${errors} errors` : ''}`;
                status.className = 'sync-status success';

                // Refresh cloud stats
                await loadCloudCacheStatus();
                // loadCloudCacheStatus also refreshes the server total.
            } else {
                status.textContent = '✗ ' + (response?.error || 'Sync failed');
                status.className = 'sync-status error';
            }
        } catch (error) {
            status.textContent = '✗ ' + error.message;
            status.className = 'sync-status error';
        } finally {
            // Re-enable button
            btn.disabled = false;
            btn.replaceChildren(dialogIcon('cloud', 16), document.createTextNode(' Sync Local Cache to Cloud'));
        }
    }

    function updateCloudCacheUI(enabled, configured, stats) {
        const active = enabled && configured;
        cloudEnabled = enabled;
        elements.optCloudCache.disabled = saving;
        elements.optCloudCache.checked = enabled;
        const status = !configured ? 'unconfigured' : enabled ? 'enabled' : 'disabled';
        elements.cloudStatusIndicator.className = 'status-indicator status-' + status;
        elements.cloudStatusText.textContent = !configured ? 'Not Configured' : enabled ? 'Connected' : 'Disabled';
        elements.cloudUnconfigured.style.display = configured ? 'none' : 'block';
        elements.cloudStats.style.display = active ? 'grid' : 'none';
        elements.cloudActions.style.display = active ? 'flex' : 'none';
        if (!active) elements.cloudTotalEntries.textContent = '-';
        if (stats) {
            elements.cloudLookups.textContent = stats.lookups || 0;
            elements.cloudHits.textContent = stats.hits || 0;
            elements.cloudContributions.textContent = stats.contributions || 0;
        }
    }

    return loadCloudCacheStatus;
}
