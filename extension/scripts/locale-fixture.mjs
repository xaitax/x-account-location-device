import fs from 'node:fs';

export const catalog = locale => JSON.parse(fs.readFileSync(new URL(
    '../src/_locales/' + locale + '/messages.json', import.meta.url), 'utf8'));
const english = catalog('en');
export const message = (key, ...args) => english[key].message.replace(/\$(\d)/g, (_, n) => args[n - 1]);
