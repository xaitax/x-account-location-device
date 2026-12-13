import { VERSION, MESSAGE_TYPES } from '../shared/constants.js';
import { PROFILE_MESSAGES } from '../shared/profiles.js';
import { BACKUP_FORMAT, prepareBackupImport } from '../shared/backup.js';

/** Read one coherent snapshot for both current and legacy backup readers. */
export function createBackupActions({ elements, lists, profileClient, showSaveStatus, reload }) {
    async function exportBackup() {
        elements.btnExportCache.disabled = true;
        try {
            const [profiles, cache, theme, cloud] = await Promise.all([
                PROFILE_MESSAGES.EXPORT_PROFILES, MESSAGE_TYPES.GET_CACHE,
                MESSAGE_TYPES.GET_THEME, MESSAGE_TYPES.GET_CLOUD_CACHE_STATUS
            ].map(type => profileClient.send({ type, payload: {} })));
            if (!profiles?.success || !cache?.success || !theme?.success || !cloud?.success) {
                throw new Error('Could not read every store for export.');
            }
            // Older readers expect active settings and lists at the top level.
            // Use the same profile copy for both representations, even during edits.
            const active = profiles.data.profiles.find(profile => profile.id === profiles.profileId);
            if (!active || !profiles.globalSettings) throw new Error('Missing selected profile for export.');
            const data = {
                profiles: profiles.data, settings: { ...profiles.globalSettings, ...active.settings },
                ...active.filters, cache: cache.data, theme: theme.theme, cloudCacheEnabled: cloud.enabled
            };
            const backup = { exportedAt: new Date().toISOString(), version: VERSION,
                exportFormat: BACKUP_FORMAT, ...prepareBackupImport(data) };
            const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `x-posed-backup-${new Date().toISOString().split('T')[0]}.json`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showSaveStatus('Backup exported');
        } catch (error) {
            console.error('Failed to export data:', error);
            showSaveStatus('Could not export a complete backup. Please try again.', true);
        } finally {
            elements.btnExportCache.disabled = false;
        }
    }

    async function handleImportFile(file) {
        const status = elements.importStatus;
        const showStatus = (text, error = false) => {
            status.textContent = text;
            status.className = `import-status ${error ? 'error' : 'success'}`;
            status.style.display = 'block';
        };
        try {
            let data;
            try { data = JSON.parse(await file.text()); }
            catch { showStatus('Invalid JSON file. Please select an X-Posed backup.', true); return; }
            if (!data || typeof data !== 'object' || Array.isArray(data) || (!data.version && !data.exportFormat)) {
                showStatus('This does not appear to be an X-Posed backup file.', true);
                return;
            }
            const payload = prepareBackupImport(data);
            const entries = lists.filter(source => Array.isArray(payload[source.field]))
                .map(source => `${data[source.field].length} ${source.label}`);
            if (payload.settings) entries.unshift('Settings');
            if (payload.profiles) entries.push(`${payload.profiles.profiles.length} saved profiles`);
            if (Object.hasOwn(payload, 'theme')) entries.push(`Theme: ${payload.theme}`);
            if (Object.hasOwn(payload, 'cloudCacheEnabled')) entries.push(`Community cache: ${payload.cloudCacheEnabled ? 'on' : 'off'}`);
            if (Array.isArray(payload.cache)) entries.push(`${payload.cache.length} cached accounts`);
            if (!confirm([
                `Import backup from ${data.version ? `v${data.version}` : 'X-Posed'}?`,
                ...entries,
                'Included settings, preferences and filter lists will replace their current values. Fields missing from this backup will be kept. Cached accounts will be merged.',
                'Continue?'
            ].join('\n\n'))) return;
            const response = await profileClient.send({ type: MESSAGE_TYPES.IMPORT_DATA, payload });
            if (!response?.success) throw new Error(response?.error || 'Import failed');
            const loaded = await reload();
            const skipped = response.skippedCache > 0
                ? ` ${response.skippedCache} cached accounts were skipped because they were outdated, invalid or already up to date.` : '';
            showStatus(loaded ? `Backup imported. Your settings and filters are up to date.${skipped}`
                : 'Backup imported, but this page could not reload every setting. Please reload the page.', !loaded);
        } catch (error) {
            showStatus(`Import failed: ${error.message}`, true);
        }
    }

    return { exportBackup, handleImportFile };
}
