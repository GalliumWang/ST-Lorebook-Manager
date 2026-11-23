// World Info / Lorebook schema constants, normalization, lossless conversion, search, and batch helpers.

import { canonicalUidFromKey, deepClone, sanitizeWorldName, uidKey } from './utils.js';

export const POSITION_OPTIONS = [
    [0, '角色定义前 (Before Char)'],
    [1, '角色定义后 (After Char)'],
    [2, '作者注释前 (AN Top)'],
    [3, '作者注释后 (AN Bottom)'],
    [4, '@ Depth 指定深度'],
    [5, '示例对话前 (EM Top)'],
    [6, '示例对话后 (EM Bottom)'],
    [7, 'Outlet 宏插槽'],
];

export const POSITION_SHORT = {
    0: '角色前',
    1: '角色后',
    2: 'AN前',
    3: 'AN后',
    4: '@Depth',
    5: '示例前',
    6: '示例后',
    7: 'Outlet',
};

export const ROLE_OPTIONS = [
    [0, 'System'],
    [1, 'User'],
    [2, 'Assistant'],
];

export const LOGIC_OPTIONS = [
    [0, '包含任一 (AND ANY)'],
    [1, '不全包含 (NOT ALL)'],
    [2, '完全不含 (NOT ANY)'],
    [3, '全部包含 (AND ALL)'],
];

export const TRISTATE_OPTIONS = [
    ['', '跟随全局'],
    ['true', '是 (开启)'],
    ['false', '否 (关闭)'],
];

export const TRIGGER_OPTIONS = [
    ['normal', '正常发送 (Normal)'],
    ['continue', '继续生成 (Continue)'],
    ['impersonate', '代写扮演 (Impersonate)'],
    ['swipe', '切换重生成 (Swipe)'],
    ['regenerate', '重新生成 (Regenerate)'],
    ['quiet', '后台静默 (Quiet)'],
];

export const MATCH_SOURCES = [
    ['matchPersonaDescription', 'Persona 描述'],
    ['matchCharacterDescription', '角色描述'],
    ['matchCharacterPersonality', '角色性格'],
    ['matchCharacterDepthPrompt', '角色深度提示词'],
    ['matchScenario', '场景设定 (Scenario)'],
    ['matchCreatorNotes', '作者备注'],
];

export const NULLABLE_NUMBERS = new Set(['scanDepth', 'sticky', 'cooldown', 'delay']);

export function normalizeStringArray(val, splitComma = false) {
    if (Array.isArray(val)) {
        return val
            .filter(v => v !== null && v !== undefined)
            .map(v => String(v).trim())
            .filter(Boolean);
    }
    if (typeof val === 'string' && val.trim()) {
        return splitComma
            ? val.split(',').map(s => s.trim()).filter(Boolean)
            : [val.trim()];
    }
    return [];
}

export function normalizeCharacterFilter(cf) {
    if (!cf || typeof cf !== 'object' || Array.isArray(cf)) {
        return { isExclude: false, names: [], tags: [] };
    }
    return {
        isExclude: Boolean(cf.isExclude),
        names: normalizeStringArray(cf.names),
        tags: normalizeStringArray(cf.tags),
    };
}

/**
 * Creates a complete SillyTavern World Info entry with all modern fields initialized.
 */
export function newEntry(uid = 0, displayIndex = typeof uid === 'number' ? uid : 0) {
    return {
        uid,
        key: [],
        keysecondary: [],
        comment: '',
        content: '',
        constant: false,
        vectorized: false,
        selective: true,
        selectiveLogic: 0,
        addMemo: false,
        order: 100,
        position: 0,
        disable: false,
        ignoreBudget: false,
        excludeRecursion: false,
        preventRecursion: false,
        matchPersonaDescription: false,
        matchCharacterDescription: false,
        matchCharacterPersonality: false,
        matchCharacterDepthPrompt: false,
        matchScenario: false,
        matchCreatorNotes: false,
        delayUntilRecursion: 0,
        probability: 100,
        useProbability: true,
        depth: 4,
        outletName: '',
        group: '',
        groupOverride: false,
        groupWeight: 100,
        scanDepth: null,
        caseSensitive: null,
        matchWholeWords: null,
        useGroupScoring: null,
        automationId: '',
        role: 0,
        sticky: null,
        cooldown: null,
        delay: null,
        triggers: [],
        characterFilter: { isExclude: false, names: [], tags: [] },
        displayIndex,
    };
}

/**
 * Repairs and normalizes a loaded world object WITHOUT stripping unknown fields or custom extensions.
 * Supports both integer keys ("0", "1") and arbitrary string/UUID keys ("entry_a").
 */
export function normalizeWorldData(raw) {
    const world = (raw && typeof raw === 'object' && !Array.isArray(raw))
        ? deepClone(raw)
        : { entries: {} };

    if (!world.entries || typeof world.entries !== 'object' || Array.isArray(world.entries)) {
        world.entries = {};
    }

    const normalizedEntries = {};
    let fallbackIndex = 0;
    for (const [rawKey, rawEntry] of Object.entries(world.entries)) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const keyStr = uidKey(rawKey);
        const canonicalUid = canonicalUidFromKey(keyStr);
        const entry = { ...rawEntry };

        // Always keep entry.uid aligned with its outer entries map key (supports numeric & string keys)
        entry.uid = canonicalUid;

        if (!Array.isArray(entry.key)) entry.key = normalizeStringArray(entry.key, true);
        if (!Array.isArray(entry.keysecondary)) entry.keysecondary = normalizeStringArray(entry.keysecondary, true);
        if (typeof entry.comment !== 'string') entry.comment = String(entry.comment ?? '');
        if (typeof entry.content !== 'string') entry.content = String(entry.content ?? '');
        if (!Array.isArray(entry.triggers)) entry.triggers = normalizeStringArray(entry.triggers);

        if (typeof entry.delayUntilRecursion === 'boolean') {
            entry.delayUntilRecursion = entry.delayUntilRecursion ? 1 : 0;
        }

        // Hydrate characterFilter from entry.characterFilter or extensions.character_filter if present
        if (entry.characterFilter && typeof entry.characterFilter === 'object') {
            entry.characterFilter = normalizeCharacterFilter(entry.characterFilter);
        } else if (entry.extensions?.character_filter && typeof entry.extensions.character_filter === 'object') {
            entry.characterFilter = normalizeCharacterFilter(entry.extensions.character_filter);
        }

        if (entry.displayIndex === undefined || entry.displayIndex === null || !Number.isFinite(Number(entry.displayIndex))) {
            const extDisplayIdx = entry.extensions?.display_index;
            if (extDisplayIdx !== undefined && extDisplayIdx !== null && Number.isFinite(Number(extDisplayIdx))) {
                entry.displayIndex = Number(extDisplayIdx);
            } else {
                entry.displayIndex = typeof canonicalUid === 'number' ? canonicalUid : fallbackIndex;
            }
        } else {
            entry.displayIndex = Number(entry.displayIndex);
        }
        fallbackIndex++;
        normalizedEntries[keyStr] = entry;
    }

    world.entries = normalizedEntries;
    return world;
}

/**
 * Allocates the next `displayIndex` at the end of a world's custom order (matches SillyTavern native behavior).
 */
export function allocateNextDisplayIndex(entries) {
    const obj = entries && typeof entries === 'object' ? entries : {};
    let maxIdx = -1;
    for (const v of Object.values(obj)) {
        const d = Number(v?.displayIndex);
        if (Number.isFinite(d) && d > maxIdx) maxIdx = d;
    }
    return maxIdx + 1;
}

/**
 * Comparator matching SillyTavern's built-in `Custom` sort (`sortWorldInfoEntries` with `sortRule === 'custom'`):
 *  1. Primary: `displayIndex` ascending
 *  2. Secondary: `order` descending (`b.order - a.order`)
 *  3. Tertiary: `uid` ascending (with numeric-aware string key fallback)
 */
export function compareEntriesCustom([ka, a], [kb, b]) {
    const fallbackA = Number.isFinite(Number(a?.uid)) ? Number(a.uid) : 0;
    const fallbackB = Number.isFinite(Number(b?.uid)) ? Number(b.uid) : 0;
    const da = Number.isFinite(Number(a?.displayIndex)) ? Number(a.displayIndex) : fallbackA;
    const db = Number.isFinite(Number(b?.displayIndex)) ? Number(b.displayIndex) : fallbackB;
    if (da !== db) return da - db;

    const oa = Number.isFinite(Number(a?.order)) ? Number(a.order) : 100;
    const ob = Number.isFinite(Number(b?.order)) ? Number(b.order) : 100;
    if (ob !== oa) return ob - oa;

    const ua = Number(ka);
    const ub = Number(kb);
    if (Number.isFinite(ua) && Number.isFinite(ub) && ua !== ub) return ua - ub;
    return String(ka).localeCompare(String(kb), 'zh-CN', { numeric: true });
}

/**
 * Applies a new custom order for `orderedVisibleKeys` onto `entries` in place.
 * - When all entries are visible, compacts `displayIndex` cleanly to `0..N-1`.
 * - When a search filter is active (`orderedVisibleKeys` is a subset), swaps only the slots occupied
 *   by those visible entries while keeping hidden entries in their exact relative positions.
 * - Returns `{ changed: false, touchedKeys: [] }` without mutating if the resulting sequence is unchanged.
 */
export function reorderEntriesCustom(entries, orderedVisibleKeys) {
    if (!entries || typeof entries !== 'object' || !Array.isArray(orderedVisibleKeys)) {
        return { changed: false, touchedKeys: [] };
    }

    const allPairs = Object.entries(entries)
        .filter(([, e]) => e && typeof e === 'object' && !Array.isArray(e))
        .sort(compareEntriesCustom);

    if (allPairs.length < 2) {
        return { changed: false, touchedKeys: [] };
    }

    const oldFullKeys = allPairs.map(([k]) => k);
    const validAllSet = new Set(oldFullKeys);
    const seenVisible = new Set();
    const cleanVisible = [];
    for (const rawKey of orderedVisibleKeys) {
        const k = uidKey(rawKey);
        if (validAllSet.has(k) && !seenVisible.has(k)) {
            seenVisible.add(k);
            cleanVisible.push(k);
        }
    }

    if (cleanVisible.length < 2) {
        return { changed: false, touchedKeys: [] };
    }

    let visCursor = 0;
    const newFullKeys = oldFullKeys.map(k => (seenVisible.has(k) ? cleanVisible[visCursor++] : k));

    const orderSame = newFullKeys.length === oldFullKeys.length
        && newFullKeys.every((k, i) => k === oldFullKeys[i]);
    if (orderSame) {
        return { changed: false, touchedKeys: [] };
    }

    const touchedKeys = [];
    newFullKeys.forEach((k, idx) => {
        const entry = entries[k];
        if (entry && entry.displayIndex !== idx) {
            entry.displayIndex = idx;
            touchedKeys.push(k);
        }
    });

    return { changed: true, touchedKeys };
}

/**
 * Allocates a guaranteed non-colliding integer UID for an `entries` map (even if string keys also exist).
 */
export function allocateNextUid(entries) {
    const obj = entries && typeof entries === 'object' ? entries : {};
    let maxNum = -1;
    for (const [k, v] of Object.entries(obj)) {
        const kn = Number(k);
        if (Number.isSafeInteger(kn) && kn > maxNum) maxNum = kn;
        const vn = Number(v?.uid);
        if (Number.isSafeInteger(vn) && vn > maxNum) maxNum = vn;
    }
    let candidate = Math.max(0, maxNum + 1);
    while (Object.hasOwn(obj, String(candidate))) {
        candidate++;
    }
    return candidate;
}

/**
 * Converts a V2/V3 embedded `character_book` (entries array) to native SillyTavern world format
 * (entries object), preserving `enabled ?? true`, `characterFilter`, `triggers`, `outletName`,
 * `match*` flags, and any custom `extensions`.
 */
export function convertCharacterBookToNative(book) {
    const result = { entries: {} };
    if (book && typeof book === 'object') {
        if (typeof book.name === 'string' && book.name.trim()) result.name = book.name.trim();
        if (typeof book.description === 'string' && book.description) result.description = book.description;
        if (book.extensions && typeof book.extensions === 'object' && !Array.isArray(book.extensions)) {
            result.extensions = deepClone(book.extensions);
        }
    }

    const list = Array.isArray(book?.entries) ? book.entries : [];
    const usedKeys = new Set();

    list.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object') return;
        let rawId = entry.id ?? entry.uid ?? index;
        let keyStr = uidKey(rawId);
        if (!keyStr || usedKeys.has(keyStr)) {
            let n = index;
            while (usedKeys.has(String(n))) n++;
            rawId = n;
            keyStr = String(n);
        }
        usedKeys.add(keyStr);
        const uid = canonicalUidFromKey(keyStr);
        const ext = (entry.extensions && typeof entry.extensions === 'object' && !Array.isArray(entry.extensions))
            ? deepClone(entry.extensions)
            : {};

        const posFromString = entry.position === 'before_char'
            ? 0
            : entry.position === 'after_char'
                ? 1
                : Number.isFinite(Number(entry.position))
                    ? Number(entry.position)
                    : 0;

        const delayRaw = entry.delayUntilRecursion ?? ext.delay_until_recursion ?? 0;
        const delayVal = typeof delayRaw === 'boolean' ? (delayRaw ? 1 : 0) : (Number(delayRaw) || 0);

        const cfSource = entry.characterFilter ?? ext.character_filter ?? null;
        const characterFilter = normalizeCharacterFilter(cfSource);

        const comment = entry.comment || entry.name || '';
        const secondaryKeys = normalizeStringArray(entry.secondary_keys ?? entry.keysecondary, true);
        const selectiveDefault = secondaryKeys.length > 0 ? true : true;

        const nativeEntry = {
            ...newEntry(uid, ext.display_index ?? (typeof uid === 'number' ? uid : index)),
            key: normalizeStringArray(entry.keys ?? entry.key, true),
            keysecondary: secondaryKeys,
            comment,
            content: typeof entry.content === 'string' ? entry.content : String(entry.content ?? ''),
            constant: Boolean(entry.constant ?? ext.constant ?? false),
            vectorized: Boolean(entry.vectorized ?? ext.vectorized ?? false),
            selective: entry.selective ?? selectiveDefault,
            selectiveLogic: ext.selectiveLogic ?? entry.selectiveLogic ?? 0,
            addMemo: entry.addMemo ?? Boolean(comment),
            order: entry.insertion_order ?? entry.order ?? 100,
            position: ext.position ?? posFromString,
            disable: !(entry.enabled ?? (entry.disable !== undefined ? !entry.disable : true)),
            ignoreBudget: Boolean(entry.ignoreBudget ?? ext.ignore_budget ?? false),
            excludeRecursion: Boolean(entry.excludeRecursion ?? ext.exclude_recursion ?? false),
            preventRecursion: Boolean(entry.preventRecursion ?? ext.prevent_recursion ?? false),
            delayUntilRecursion: delayVal,
            probability: ext.probability ?? entry.probability ?? 100,
            useProbability: ext.useProbability ?? entry.useProbability ?? true,
            depth: ext.depth ?? entry.depth ?? 4,
            outletName: entry.outletName ?? ext.outlet_name ?? '',
            group: ext.group ?? entry.group ?? '',
            groupOverride: Boolean(ext.group_override ?? entry.groupOverride ?? false),
            groupWeight: ext.group_weight ?? entry.groupWeight ?? 100,
            scanDepth: ext.scan_depth ?? entry.scanDepth ?? null,
            caseSensitive: ext.case_sensitive ?? entry.case_sensitive ?? entry.caseSensitive ?? null,
            matchWholeWords: ext.match_whole_words ?? entry.matchWholeWords ?? null,
            useGroupScoring: ext.use_group_scoring ?? entry.useGroupScoring ?? null,
            automationId: ext.automation_id ?? entry.automationId ?? '',
            role: ext.role ?? entry.role ?? 0,
            sticky: ext.sticky ?? entry.sticky ?? null,
            cooldown: ext.cooldown ?? entry.cooldown ?? null,
            delay: ext.delay ?? entry.delay ?? null,
            triggers: normalizeStringArray(entry.triggers ?? ext.triggers),
            characterFilter,
            matchPersonaDescription: Boolean(entry.matchPersonaDescription ?? ext.match_persona_description ?? false),
            matchCharacterDescription: Boolean(entry.matchCharacterDescription ?? ext.match_character_description ?? false),
            matchCharacterPersonality: Boolean(entry.matchCharacterPersonality ?? ext.match_character_personality ?? false),
            matchCharacterDepthPrompt: Boolean(entry.matchCharacterDepthPrompt ?? ext.match_character_depth_prompt ?? false),
            matchScenario: Boolean(entry.matchScenario ?? ext.match_scenario ?? false),
            matchCreatorNotes: Boolean(entry.matchCreatorNotes ?? ext.match_creator_notes ?? false),
        };

        // Preserve any third-party / preset custom keys inside entry.extensions
        if (Object.keys(ext).length > 0) {
            nativeEntry.extensions = ext;
        }

        result.entries[keyStr] = nativeEntry;
    });

    return result;
}

/**
 * Parses an imported JSON object into `{ worldData, preferredName }`.
 * Prefers the disk filename (`baseName`) for native ST world files so stale internal `json.name`
 * (like "New World Info") never hijacks the imported book's filename.
 */
export function extractImportedWorld(json, fileName = '') {
    const baseName = String(fileName || '').replace(/\.(json|png)$/i, '').trim();

    if (json && json.entries && !Array.isArray(json.entries) && typeof json.entries === 'object') {
        const worldData = normalizeWorldData(json);
        const preferredName = sanitizeWorldName(baseName) || sanitizeWorldName(json.name) || '导入的世界书';
        return { worldData, preferredName };
    }

    if (json && Array.isArray(json.entries)) {
        const worldData = normalizeWorldData(convertCharacterBookToNative(json));
        const preferredName = sanitizeWorldName(baseName) || sanitizeWorldName(json.name) || '导入的世界书';
        return { worldData, preferredName };
    }

    const cardBook = json?.data?.character_book || json?.character_book;
    if (cardBook && Array.isArray(cardBook.entries)) {
        const worldData = normalizeWorldData(convertCharacterBookToNative(cardBook));
        const preferredName = sanitizeWorldName(cardBook.name)
            || sanitizeWorldName(baseName)
            || sanitizeWorldName(json?.data?.name || json?.name)
            || '导入的世界书';
        return { worldData, preferredName };
    }

    return null;
}

/**
 * Prepares a working world copy for saving (keeps secondary-key entries selective per spec,
 * and mirrors characterFilter + displayIndex into extensions / originalData for lossless SillyTavern sync).
 */
export function prepareWorldForSave(worldData) {
    const out = deepClone(worldData || { entries: {} });
    if (!out.entries || typeof out.entries !== 'object') out.entries = {};
    const origEntries = Array.isArray(out.originalData?.entries) ? out.originalData.entries : null;

    for (const [k, e] of Object.entries(out.entries)) {
        if (!e || typeof e !== 'object') continue;
        e.uid = canonicalUidFromKey(k);
        if (Array.isArray(e.keysecondary) && e.keysecondary.length > 0 && !e.selective) {
            e.selective = true;
        }
        if (e.extensions && typeof e.extensions === 'object' && !Array.isArray(e.extensions)) {
            if (e.characterFilter) {
                e.extensions.character_filter = normalizeCharacterFilter(e.characterFilter);
            }
            if (typeof e.displayIndex === 'number' && Number.isFinite(e.displayIndex)) {
                e.extensions.display_index = e.displayIndex;
            }
        }
        if (origEntries && typeof e.displayIndex === 'number' && Number.isFinite(e.displayIndex)) {
            const orig = origEntries.find(x => x && (x.uid === e.uid || x.id === e.uid || String(x.uid ?? x.id ?? '') === k));
            if (orig && typeof orig === 'object') {
                if (!orig.extensions || typeof orig.extensions !== 'object' || Array.isArray(orig.extensions)) {
                    orig.extensions = {};
                }
                orig.extensions.display_index = e.displayIndex;
            }
        }
    }
    return out;
}

/**
 * Compiles a search query string into a matcher `{ regex, lower }` supporting optional `/pattern/flags`.
 * Malformed regexes gracefully fall back to literal substring matching without throwing.
 */
export function compileSearchMatcher(rawQuery) {
    const trimmed = String(rawQuery ?? '').trim();
    if (!trimmed) return null;
    if (trimmed.length >= 2 && trimmed.startsWith('/')) {
        const lastSlash = trimmed.lastIndexOf('/');
        if (lastSlash > 0) {
            const pattern = trimmed.slice(1, lastSlash);
            const flagsRaw = trimmed.slice(lastSlash + 1);
            if (/^[gimsuy]*$/.test(flagsRaw) && pattern.length > 0) {
                try {
                    const flags = flagsRaw.replace(/g/g, '');
                    const regex = new RegExp(pattern, flags || 'i');
                    return {
                        raw: trimmed,
                        isRegex: true,
                        test(text) {
                            if (!text) return false;
                            regex.lastIndex = 0;
                            return regex.test(String(text));
                        },
                        snippet(text, maxLen = 72) {
                            const str = String(text ?? '');
                            regex.lastIndex = 0;
                            const m = regex.exec(str);
                            if (!m) return '';
                            const idx = m.index;
                            const start = Math.max(0, idx - 18);
                            const slice = str.slice(start, start + maxLen).replace(/\s+/g, ' ').trim();
                            return (start > 0 ? '…' : '') + slice + (start + maxLen < str.length ? '…' : '');
                        },
                    };
                } catch {
                    // Fall through to plain substring matcher
                }
            }
        }
    }
    const lower = trimmed.toLowerCase();
    return {
        raw: trimmed,
        isRegex: false,
        test(text) {
            if (!text) return false;
            return String(text).toLowerCase().includes(lower);
        },
        snippet(text, maxLen = 72) {
            const str = String(text ?? '');
            const idx = str.toLowerCase().indexOf(lower);
            if (idx === -1) return '';
            const start = Math.max(0, idx - 18);
            const slice = str.slice(start, start + maxLen).replace(/\s+/g, ' ').trim();
            return (start > 0 ? '…' : '') + slice + (start + maxLen < str.length ? '…' : '');
        },
    };
}

/**
 * Checks whether an entry matches a compiled search matcher and returns match details for full-text search.
 */
export function matchEntryDetails(entry, matcher) {
    if (!entry || typeof entry !== 'object') return null;
    if (!matcher) return { matched: true, field: '', snippet: '' };

    const comment = entry.comment || '';
    if (matcher.test(comment)) {
        return { matched: true, field: '标题', snippet: matcher.snippet(comment) || comment.slice(0, 60) };
    }
    for (const k of entry.key || []) {
        if (matcher.test(k)) {
            return { matched: true, field: '关键词', snippet: String(k).slice(0, 60) };
        }
    }
    for (const k of entry.keysecondary || []) {
        if (matcher.test(k)) {
            return { matched: true, field: '次要词', snippet: String(k).slice(0, 60) };
        }
    }
    const content = entry.content || '';
    if (matcher.test(content)) {
        return { matched: true, field: '正文', snippet: matcher.snippet(content) };
    }
    if (entry.group && matcher.test(entry.group)) {
        return { matched: true, field: '分组', snippet: String(entry.group) };
    }
    if (entry.outletName && matcher.test(entry.outletName)) {
        return { matched: true, field: 'Outlet', snippet: String(entry.outletName) };
    }
    if (entry.automationId && matcher.test(entry.automationId)) {
        return { matched: true, field: '自动化ID', snippet: String(entry.automationId) };
    }
    return null;
}

export function entryMatchesSearch(entry, matcherOrQuery) {
    if (!matcherOrQuery) return true;
    const matcher = typeof matcherOrQuery === 'string'
        ? compileSearchMatcher(matcherOrQuery)
        : matcherOrQuery;
    if (!matcher) return true;
    return Boolean(matchEntryDetails(entry, matcher));
}

/**
 * Copies or moves selected entries from `sourceEntries` into `targetWorldData`, allocating fresh
 * non-colliding integer UIDs in the target world and preserving every entry property.
 */
export function transferEntriesBetweenWorlds(sourceWorldData, targetWorldData, uidKeys, { move = false } = {}) {
    const src = normalizeWorldData(sourceWorldData);
    const dst = normalizeWorldData(targetWorldData);
    const addedUids = [];
    let movedCount = 0;

    for (const rawKey of uidKeys) {
        const keyStr = uidKey(rawKey);
        const entry = src.entries[keyStr];
        if (!entry) continue;
        const clone = deepClone(entry);
        const newUid = allocateNextUid(dst.entries);
        clone.uid = newUid;
        clone.displayIndex = allocateNextDisplayIndex(dst.entries);
        dst.entries[String(newUid)] = clone;
        addedUids.push(String(newUid));
        if (move) {
            delete src.entries[keyStr];
            movedCount++;
        }
    }

    return {
        sourceWorld: src,
        targetWorld: dst,
        addedUids,
        transferredCount: addedUids.length,
        movedCount,
    };
}

/**
 * Applies a partial batch field patch to selected entries in place on a cloned world object.
 * Patch keys present in `patch` are applied:
 *  - disable, position, depth, role, order, probability, useProbability,
 *    group, groupWeight, groupOverride, excludeRecursion, preventRecursion, delayUntilRecursion, ignoreBudget
 */
export function applyBatchPatchToEntries(worldData, uidKeys, patch = {}) {
    const next = normalizeWorldData(worldData);
    let updated = 0;
    const allowedFields = [
        'disable', 'position', 'depth', 'role', 'order', 'probability', 'useProbability',
        'group', 'groupWeight', 'groupOverride', 'useGroupScoring',
        'excludeRecursion', 'preventRecursion', 'delayUntilRecursion',
        'sticky', 'cooldown', 'delay', 'ignoreBudget', 'constant', 'vectorized', 'outletName',
    ];

    for (const rawKey of uidKeys) {
        const keyStr = uidKey(rawKey);
        const e = next.entries[keyStr];
        if (!e) continue;
        let touched = false;
        for (const field of allowedFields) {
            if (!Object.hasOwn(patch, field)) continue;
            if (field === 'constant' && patch.constant === true) {
                e.constant = true;
                e.vectorized = false;
            } else if (field === 'vectorized' && patch.vectorized === true) {
                e.vectorized = true;
                e.constant = false;
            } else {
                e[field] = patch[field];
            }
            touched = true;
        }
        if (touched) updated++;
    }
    return { worldData: next, updated };
}
