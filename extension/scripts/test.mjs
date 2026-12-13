// Run each source check in its own process. Several fixtures replace browser
// globals and timers. The separate build check needs both browser artifacts.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const scripts = new URL('./', import.meta.url);
const checks = readdirSync(scripts)
    .filter(name => /^check-.*\.mjs$/.test(name) && name !== 'check-build.mjs')
    .sort();

for (const check of checks) {
    console.log(`\nRunning ${check}`);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(check, scripts))], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`\nAll ${checks.length} source checks passed.`);
