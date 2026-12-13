/** Build a local startup diagnostic alongside the normal unpacked Chrome build. */
import { cp, readFile, writeFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { rollup } from 'rollup';
import config from '../rollup.config.js';

const root = 'dist/chrome-check';
const worker = config.find(entry => entry.input.endsWith('/service-worker.js'));
const manifest = JSON.parse(await readFile('dist/chrome/manifest.json', 'utf8'));
const source = await readFile('dist/chrome/content.js');
const buildId = createHash('sha256').update(source).digest('hex').slice(0, 8);
await cp('dist/chrome', root, { recursive: true, force: true });

// Keep the production content bundle byte-identical. Disable community sharing
// in this disposable copy, including first install and subsequent restarts.
const localOnly = {
    name: 'local-browser-check',
    transform(code, id) {
        if (id !== resolve('src/background/cloud-cache.js')) return;
        const variant = code
            .replace('this.apiUrl = CLOUD_CACHE_CONFIG.API_URL;', "this.apiUrl = '';")
            .replace('this.enabled = result[STORAGE_KEYS.CLOUD_CACHE_ENABLED] === true;', 'this.enabled = false;')
            .replace('async setEnabled(enabled) {', 'async setEnabled(enabled) { enabled = false;');
        if (!variant.includes("this.apiUrl = '';") || !variant.includes('setEnabled(enabled) { enabled = false;') ||
            variant.includes('this.enabled = result[')) throw Error('Check the diagnostic cloud configuration.');
        return variant;
    }
};
const { output, plugins, ...input } = worker;
const bundle = await rollup({ ...input, plugins: [localOnly, ...plugins] });
try {
    await bundle.write({ ...output, file: root + '/background.js' });
} finally {
    await bundle.close();
}

manifest.name = 'X-Posed · Startup check ' + buildId;
manifest.host_permissions = manifest.host_permissions.filter(pattern => !pattern.includes('workers.dev'));
manifest.content_scripts.push({
    matches: ['https://x.com/home*'], js: ['startup-check.js'], run_at: 'document_start'
});
await copyFile('scripts/startup-check.js', root + '/startup-check.js');
await writeFile(root + '/manifest.json', JSON.stringify(manifest, null, 2));
console.log('Diagnostic build ' + buildId + ' ready at ' + resolve(root));
