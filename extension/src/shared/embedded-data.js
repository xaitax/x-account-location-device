/**
 * X's rebuilt app (TanStack Start) writes the first results of a directly opened post,
 * search or profile into the page itself instead of requesting them after start-up.
 * Inline scripts hand X's GraphQL responses to its query cache as JSON text inside
 * JavaScript string literals, for example
 *   ($R=>$R[49].next({kind:1,requestId:3,key:"…",result:{kind:0,value:"{\"data\":…}"}}))(…)
 * (recorded 2026-12-21, build a51e8fb7: a conversation embedded 41 posts this way).
 * Those responses never pass through fetch or XHR, where page-script.js reads X's data.
 *
 * This takes the JSON texts out of a script's source. It never runs any of it.
 */
export const EMBEDDED_LIMITS = Object.freeze({
    // One inline script. A directly opened conversation measured 196 KB.
    MAX_SCRIPT_LENGTH: 4 * 1024 * 1024,
    // Shorter strings are keys and labels, not responses.
    MIN_JSON_LENGTH: 32,
    // Responses held per page until the content script's preferences arrive.
    MAX_PAYLOADS: 32,
    // Script text read per page. Later scripts are ignored.
    MAX_TOTAL_LENGTH: 8 * 1024 * 1024
});

const SIMPLE_ESCAPES = Object.freeze({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' });
const LINE_TERMINATORS = new Set(['\n', '\r', ' ', ' ']);
const HEX = /^[0-9a-fA-F]+$/;

/**
 * The value of a JavaScript string literal from its body (the text between its quotes).
 * @param {string} body
 * @returns {string|null} Null for an escape JavaScript would reject.
 */
export function decodeStringLiteral(body) {
    if (typeof body !== 'string') return null;
    // JSON's escapes mean the same in JavaScript, and X writes only those. Any other
    // escape, or a raw control character, makes JSON refuse and takes the long way.
    try {
        return JSON.parse(`"${body}"`);
    } catch { /* Not JSON-compatible; decode it by hand. */ }
    let value = '';
    let start = 0;
    for (let index = body.indexOf('\\'); index >= 0; index = body.indexOf('\\', start)) {
        value += body.slice(start, index);
        const next = body[index + 1];
        if (next === undefined) return null;
        if (next === 'x' || (next === 'u' && body[index + 2] !== '{')) {
            const digits = body.slice(index + 2, index + (next === 'x' ? 4 : 6));
            if (digits.length !== (next === 'x' ? 2 : 4) || !HEX.test(digits)) return null;
            value += String.fromCharCode(parseInt(digits, 16));
            start = index + 2 + digits.length;
        } else if (next === 'u') {
            const close = body.indexOf('}', index + 3);
            const digits = close < 0 ? '' : body.slice(index + 3, close);
            if (!digits || digits.length > 6 || !HEX.test(digits) || parseInt(digits, 16) > 0x10FFFF) return null;
            value += String.fromCodePoint(parseInt(digits, 16));
            start = close + 1;
        } else if (LINE_TERMINATORS.has(next)) {
            // A line continuation adds nothing.
            start = index + (next === '\r' && body[index + 2] === '\n' ? 3 : 2);
        } else if (next >= '0' && next <= '9') {
            // Only \0 not followed by a digit is allowed in strict code.
            if (next !== '0' || /[0-9]/.test(body[index + 2] || '')) return null;
            value += '\0';
            start = index + 2;
        } else {
            value += SIMPLE_ESCAPES[next] ?? next;
            start = index + 2;
        }
    }
    return value + body.slice(start);
}

/** Index of the quote that closes the literal opened at start, or -1 if the text ends first. */
function literalEnd(text, start) {
    const quote = text[start];
    for (let index = text.indexOf(quote, start + 1); index >= 0; index = text.indexOf(quote, index + 1)) {
        // A quote after an odd number of backslashes is part of the text.
        let slashes = 0;
        while (text[index - 1 - slashes] === '\\') slashes++;
        if (slashes % 2 === 0) return index;
    }
    return -1;
}

/**
 * X's responses embedded in one inline script: every double-quoted string literal whose
 * text is a JSON object. Other literals, comments and code are skipped unread.
 * @param {string} text - The script's source.
 * @returns {object[]} Parsed responses, in source order.
 */
export function readEmbeddedPayloads(text) {
    if (typeof text !== 'string' || text.length > EMBEDDED_LIMITS.MAX_SCRIPT_LENGTH ||
        !text.includes('__typename')) return [];
    const payloads = [];
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (char === '/' && (text[index + 1] === '*' || text[index + 1] === '/')) {
            const end = text[index + 1] === '*' ? text.indexOf('*/', index + 2) : text.indexOf('\n', index + 2);
            if (end < 0) break;
            index = text[index + 1] === '*' ? end + 1 : end;
            continue;
        }
        if (char !== '"' && char !== '\'' && char !== '`') continue;
        const end = literalEnd(text, index);
        if (end < 0) break;
        if (char === '"' && end - index - 1 >= EMBEDDED_LIMITS.MIN_JSON_LENGTH && text[index + 1] === '{') {
            const json = decodeStringLiteral(text.slice(index + 1, end));
            try {
                const value = json === null ? null : JSON.parse(json);
                if (value && typeof value === 'object' && !Array.isArray(value)) payloads.push(value);
            } catch { /* Not JSON: an ordinary string. */ }
        }
        index = end;
    }
    return payloads;
}
