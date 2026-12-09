/**
 * Build src/welcome/sample-account.js, the setup guide's real @elonmusk example.
 *
 * Usage: node scripts/make-sample-account.mjs <capture-dir> <YYYY-MM-DD> [--out <file>]
 * The date is the day of the X capture and is required for one (X's About response
 * has no date of its own). A cloud.json source may omit it and uses the record's time.
 *
 * Preferred input, captured from X in a signed-in browser with X-Posed:
 *   AboutAccountQuery.json  (the About response X-Posed reads)
 *   UserByScreenName.json   (X's profile response; counts, avatar, bio)
 *   SearchTimeline.json or TweetDetail.json  (contains the sample post)
 * These pass through X-Posed's own parsers unchanged.
 *
 * Provisional input: cloud.json, the community-cache lookup for elonmusk. It has
 * fewer fields (no counts, avatar or verification) and maps exactly like
 * src/background/cloud-cache.js does. Replace it with an X capture before release.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseAccountResponse } from '../src/shared/account-response.js';
import { projectProfileUser } from '../src/shared/profile-data.js';

const SCREEN_NAME = 'elonmusk';
const POST_TEXT = 'The tower has caught the rocket!!';
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outArg = outIndex === -1 ? null : args.splice(outIndex, 2)[1];
const [dir, dateArg] = args;
if (!dir) throw new Error('usage: make-sample-account.mjs <capture-dir> <YYYY-MM-DD> [--out <file>]');
if (dateArg !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(dateArg)) throw new Error(`Not a capture date: ${dateArg}`);
const read = name => {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

function findUser(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.__typename === 'User' && node.core?.screen_name?.toLowerCase() === SCREEN_NAME) return node;
    for (const value of Object.values(node)) {
        const found = findUser(value);
        if (found) return found;
    }
    return null;
}

function findPost(node) {
    if (!node || typeof node !== 'object') return null;
    const text = node.legacy?.full_text;
    if (node.__typename === 'Tweet' && typeof text === 'string' && text.startsWith(POST_TEXT)) {
        // X renders only display_text_range (in code points); the rest is the media's t.co link.
        const [start, end] = Array.isArray(node.legacy.display_text_range) ? node.legacy.display_text_range : [];
        const shown = Number.isInteger(start) && Number.isInteger(end) ? Array.from(text).slice(start, end).join('') : text;
        return { id: node.rest_id || null, text: shown, createdAt: node.legacy.created_at || null };
    }
    for (const value of Object.values(node)) {
        const found = findPost(value);
        if (found) return found;
    }
    return null;
}

function fromCloud(record) {
    // Mirrors src/background/cloud-cache.js (lookup results → cache entry).
    const createdAtMs = Number.isInteger(record.c) && record.c > 0 ? record.c * 1000 : null;
    return {
        location: record.l, device: record.d, locationAccurate: record.a !== false, fromCloud: true,
        timestamp: Number.isFinite(record.t) ? record.t * 1000 : null,
        meta: { partial: true, affiliate: record.af ? { name: record.af } : null, affiliateUsername: null,
            restId: record.id, createdAt: createdAtMs ? new Date(createdAtMs).toISOString() : null,
            usernameChanges: Number.isInteger(record.uc) ? record.uc : null }
    };
}

const about = read('AboutAccountQuery.json');
const user = findUser(read('UserByScreenName.json'));
const cloud = read('cloud.json')?.results?.[SCREEN_NAME] || null;
let info, profile, source;
if (about) {
    if (!dateArg) throw new Error('Pass the capture date (YYYY-MM-DD) for an X capture.');
    info = parseAccountResponse(about, SCREEN_NAME, { fullMetadata: true });
    profile = user ? projectProfileUser(user) : { u: SCREEN_NAME, i: info.meta?.restId };
    source = 'X (AboutAccountQuery' + (user ? ', UserByScreenName' : '') + ')';
} else if (cloud) {
    info = fromCloud(cloud);
    profile = { u: SCREEN_NAME, i: cloud.id };
    source = 'community cache (provisional; replace with an X capture)';
} else {
    throw new Error('No AboutAccountQuery.json or cloud.json in ' + dir);
}
const post = findPost(read('TweetDetail.json')) || findPost(read('SearchTimeline.json')) || { id: null, text: POST_TEXT, createdAt: null };
const capturedAt = dateArg || new Date(info.timestamp || Date.now()).toISOString().slice(0, 10);
const sample = { screenName: SCREEN_NAME, displayName: user?.core?.name || 'Elon Musk', capturedAt, source, info, profile, post };

const out = outArg ? path.resolve(outArg) : fileURLToPath(new URL('../src/welcome/sample-account.js', import.meta.url));
fs.writeFileSync(out, `/* eslint-disable quotes -- generated JSON data */
/**
 * The setup guide's example account, as X reported it on ${capturedAt}.
 * Generated by scripts/make-sample-account.mjs from ${source}.
 * Do not edit by hand: re-run the script with a fresh capture instead.
 */
const freeze = value => {
    if (value && typeof value === 'object') {
        for (const item of Object.values(value)) freeze(item);
        Object.freeze(value);
    }
    return value;
};

export const SAMPLE_ACCOUNT = freeze(${JSON.stringify(sample, null, 4)});
`);
console.log(`wrote ${path.relative(process.cwd(), out)} from ${source}`);
