// Pure utility helpers for ST-Lorebook-Manager (zero DOM globals required).

const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

export function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
}

const NATURAL_COLLATOR = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true });
const TIE_BREAKER_COLLATOR = new Intl.Collator('zh-CN');

/**
 * Natural locale-aware string comparator (zh-CN, case-insensitive, numeric-aware).
 * Ensures names with numeric segments (e.g. `XXX_16_...` vs `XXX_157_...`) sort by
 * numeric value instead of lexicographical digit order, with deterministic tie-breaking.
 */
export function compareNatural(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    return NATURAL_COLLATOR.compare(sa, sb) || TIE_BREAKER_COLLATOR.compare(sa, sb);
}

/**
 * Generates an RFC-4122-shaped ID safe across both HTTPS/localhost and HTTP LAN contexts.
 * Matches /^[\w-]{1,80}$/ required by _cl_lorebook_folders.json schema.
 */
export function generateId(cryptoObj = globalThis.crypto) {
    if (typeof cryptoObj?.randomUUID === 'function') {
        return cryptoObj.randomUUID();
    }
    if (typeof cryptoObj?.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        cryptoObj.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    return `slm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Sanitizes a world info filename to match SillyTavern's server-side sanitize-filename behavior.
 */
export function sanitizeWorldName(raw) {
    if (raw === null || raw === undefined) return '';
    let s = String(raw).trim().replace(/\.json$/i, '');
    s = s.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
    s = s.replace(/^\.+|\.+$/g, '').trim();
    return s.slice(0, 200);
}

/**
 * Encodes arbitrary UTF-8 text to Base64 without stack overflow on large JSON payloads.
 */
export function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(String(str ?? ''));
    const chunkSize = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    if (typeof globalThis.btoa === 'function') {
        return globalThis.btoa(bin);
    }
    return Buffer.from(String(str ?? ''), 'utf8').toString('base64');
}

/**
 * Canonical string key for indexing `entries` objects and `data-uid` attributes.
 * Preserves non-numeric / UUID entry keys without NaN coercion.
 */
export function uidKey(uid) {
    return String(uid ?? '');
}

/**
 * Converts an outer `entries` object key into a canonical `entry.uid`:
 * non-negative canonical integers become Number (ST convention), while string/UUID keys stay String.
 */
export function canonicalUidFromKey(key) {
    const str = String(key ?? '');
    if (/^(?:0|[1-9]\d*)$/.test(str)) {
        const num = Number(str);
        if (Number.isSafeInteger(num)) return num;
    }
    return str;
}

/**
 * Fast synchronous token count heuristic (used immediately and as fallback when ST tokenizer is absent).
 */
export function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    if (!str.trim()) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (
            (code >= 0x4e00 && code <= 0x9fff) ||
            (code >= 0x3400 && code <= 0x4dbf) ||
            (code >= 0x3000 && code <= 0x30ff) ||
            (code >= 0xac00 && code <= 0xd7af) ||
            (code >= 0xff00 && code <= 0xffef)
        ) {
            cjk++;
        } else {
            other++;
        }
    }
    return Math.max(1, Math.ceil(cjk * 0.72 + other / 3.8));
}

/**
 * Debounce helper with `.cancel()` and `.flush()`.
 */
export function debounce(fn, wait = 150) {
    let timer = null;
    let lastArgs = null;
    let lastThis = null;

    function debounced(...args) {
        lastArgs = args;
        lastThis = this;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            const a = lastArgs;
            const t = lastThis;
            lastArgs = null;
            lastThis = null;
            fn.apply(t, a);
        }, wait);
    }

    debounced.cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        lastArgs = null;
        lastThis = null;
    };

    debounced.flush = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
            const a = lastArgs;
            const t = lastThis;
            lastArgs = null;
            lastThis = null;
            fn.apply(t, a);
        }
    };

    return debounced;
}

export function deepClone(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (typeof globalThis.structuredClone === 'function') {
        try {
            return globalThis.structuredClone(obj);
        } catch {
            // Fallback for objects carrying non-cloneable properties
        }
    }
    return JSON.parse(JSON.stringify(obj));
}

/**
 * Splits a keyword input string by ASCII comma (`,`), Chinese full-width comma (`，`),
 * or newline while preserving commas inside `/regex/flags` literals (e.g. `/foo{1,3}/i`).
 */
export function splitKeywordTokens(raw) {
    const str = String(raw ?? '');
    if (!str.trim()) return [];
    const tokens = [];
    let cur = '';
    let inRegex = false;
    let inCharClass = false;
    let escaped = false;

    const flush = () => {
        const t = cur.trim();
        if (t) tokens.push(t);
        cur = '';
        inRegex = false;
        inCharClass = false;
        escaped = false;
    };

    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (!inRegex && cur.trim() === '' && ch === '/') {
            inRegex = true;
            cur += ch;
            continue;
        }
        if (inRegex) {
            cur += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '[' && !inCharClass) {
                inCharClass = true;
            } else if (ch === ']' && inCharClass) {
                inCharClass = false;
            } else if (ch === '/' && !inCharClass) {
                inRegex = false;
            }
            continue;
        }
        if (ch === ',' || ch === '，' || ch === '\n' || ch === '\r') {
            flush();
        } else {
            cur += ch;
        }
    }
    flush();
    return tokens;
}

/**
 * Returns true if `raw` ends mid-way through an unclosed `/regex` literal
 * (e.g. `/foo{1`), so typing `,` inside `{1,3}` should not prematurely commit a pill.
 */
export function isIncompleteRegexToken(raw) {
    const str = String(raw ?? '');
    let cur = '';
    let inRegex = false;
    let inCharClass = false;
    let escaped = false;

    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (!inRegex && cur.trim() === '' && ch === '/') {
            inRegex = true;
            cur += ch;
            continue;
        }
        if (inRegex) {
            cur += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '[' && !inCharClass) {
                inCharClass = true;
            } else if (ch === ']' && inCharClass) {
                inCharClass = false;
            } else if (ch === '/' && !inCharClass) {
                inRegex = false;
            }
            continue;
        }
        if (ch === ',' || ch === '，' || ch === '\n' || ch === '\r') {
            cur = '';
            inRegex = false;
            inCharClass = false;
            escaped = false;
        } else {
            cur += ch;
        }
    }
    return inRegex;
}
