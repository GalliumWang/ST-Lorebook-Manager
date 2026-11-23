// SillyTavern native bridge & persistence adapter for ST-Lorebook-Manager.
// Operates directly in SillyTavern's main window realm (no iframe), synchronizing
// `worldInfoCache`, `world_names`, `selected_world_info`, `world_info.charLore`,
// Persona lorebooks, Character primary links, Chat bindings, and `WORLDINFO_UPDATED`.

import { deepClone, estimateTokens } from './utils.js';
import { prepareWorldForSave } from './schema.js';

export const SETTINGS_KEY = 'st_lorebook_manager';
const ENTRY_COUNT_STORAGE_KEY = 'slm_entry_counts_v1';
const CHAT_LORE_KEY = 'world_info';

function stripAvatarExt(avatar) {
    return String(avatar || '').replace(/\.[^/.]+$/, '');
}

function normalizeBookList(books) {
    return [...new Set((Array.isArray(books) ? books : []).filter(b => typeof b === 'string' && b.trim()))];
}

function chatSignature(messages) {
    if (!Array.isArray(messages) || !messages.length) return '0';
    const last = messages[messages.length - 1] || {};
    return `${messages.length}:${last.send_date || ''}:${String(last.mes || '').length}`;
}

/**
 * Synchronizes SillyTavern's live `worldInfoCache` (supports both `Map` and plain object)
 * and updates any cached entry reference in place so open ST closures also see fresh data.
 */
export function syncWorldInfoCache(worldModule, worldName, worldData = null) {
    const cache = worldModule?.worldInfoCache;
    if (!cache || !worldName) return false;
    const cloned = worldData ? deepClone(worldData) : null;

    if (typeof cache.get === 'function' && typeof cache.set === 'function' && typeof cache.delete === 'function') {
        if (cloned) {
            const existing = cache.get(worldName);
            if (existing && typeof existing === 'object') {
                existing.entries = deepClone(cloned.entries || {});
                if (cloned.name !== undefined) existing.name = cloned.name;
                if (cloned.originalData !== undefined) existing.originalData = deepClone(cloned.originalData);
            }
            cache.set(worldName, cloned);
        } else {
            cache.delete(worldName);
        }
        return true;
    }

    if (typeof cache === 'object') {
        if (cloned) {
            const existing = cache[worldName];
            if (existing && typeof existing === 'object') {
                existing.entries = deepClone(cloned.entries || {});
                if (cloned.name !== undefined) existing.name = cloned.name;
                if (cloned.originalData !== undefined) existing.originalData = deepClone(cloned.originalData);
            }
            cache[worldName] = cloned;
        } else {
            delete cache[worldName];
        }
        return true;
    }

    return false;
}

export function createAdapter({
    getContext = () => globalThis.SillyTavern?.getContext?.(),
    fetchImpl = (...args) => globalThis.fetch(...args),
    loadWorldModule = null,
    storage = null,
    jQueryRef = () => globalThis.jQuery,
} = {}) {
    let worldModulePromise = null;
    const tokenMemo = new Map();
    const TOKEN_MEMO_MAX = 2000;

    async function getWorldModule() {
        if (!worldModulePromise) {
            // src/adapter.js lives at /scripts/extensions/third-party/ST-Lorebook-Manager/src/adapter.js
            // -> 4 levels up (`../../../../world-info.js`) reaches `/scripts/world-info.js`.
            const loader = loadWorldModule
                || (() => import(new URL('../../../../world-info.js', import.meta.url)));
            worldModulePromise = Promise.resolve()
                .then(() => loader())
                .catch(err => {
                    worldModulePromise = null;
                    throw err;
                });
        }
        return worldModulePromise;
    }

    function getBackingStorage() {
        if (storage) return storage;
        const ctx = getContext();
        if (ctx?.accountStorage && typeof ctx.accountStorage.getItem === 'function') {
            return ctx.accountStorage;
        }
        try {
            if (globalThis.localStorage) return globalThis.localStorage;
        } catch {
            // Ignore sandboxed storage errors
        }
        return null;
    }

    function getRequestHeaders(extra = {}) {
        const ctx = getContext();
        const base = typeof ctx?.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
        return { ...base, ...extra };
    }

    function fetchRaw(url, options = {}) {
        const ctx = getContext();
        const csrfHeaders = typeof ctx?.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : {};
        const headers = { ...csrfHeaders, ...(options.headers || {}) };
        if ((options.method || 'GET').toUpperCase() === 'GET') {
            delete headers['Content-Type'];
        }
        return fetchImpl(url, {
            credentials: 'same-origin',
            ...options,
            headers,
        });
    }

    function apiPost(url, body = {}) {
        return fetchImpl(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: getRequestHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(body),
        });
    }

    let selfEmittingDepth = 0;

    function emitWorldInfoUpdated(worldName, worldData = null) {
        const ctx = getContext();
        const eventName = ctx?.eventTypes?.WORLDINFO_UPDATED
            ?? ctx?.event_types?.WORLDINFO_UPDATED
            ?? 'worldinfo_updated';
        selfEmittingDepth++;
        try {
            ctx?.eventSource?.emit?.(eventName, worldName, worldData ? deepClone(worldData) : null);
        } catch (err) {
            console.warn('[ST-Lorebook-Manager] emit WORLDINFO_UPDATED error:', err);
        } finally {
            selfEmittingDepth--;
        }
    }

    function isSelfEmittingWorldUpdate() {
        return selfEmittingDepth > 0;
    }

    function readWorldFromNativeCache(worldModule, worldName) {
        const cache = worldModule?.worldInfoCache;
        if (!cache || !worldName) return null;
        if (typeof cache.get === 'function') {
            return cache.get(worldName) || null;
        }
        if (typeof cache === 'object') {
            return Object.hasOwn(cache, worldName) ? cache[worldName] : null;
        }
        return null;
    }

    function getNativeEditorState() {
        let worldName = '';
        let drawerOpen = false;

        if (typeof document !== 'undefined') {
            const panel = document.getElementById?.('WorldInfo');
            drawerOpen = Boolean(panel?.classList?.contains?.('openDrawer'));

            const sel = document.getElementById?.('world_editor_select');
            if (sel) {
                const opts = sel.options
                    ? Array.from(sel.options)
                    : (Array.isArray(sel.children) ? sel.children.filter(c => c.tagName === 'OPTION') : []);
                let chosen = null;
                if (sel.selectedOptions?.[0]) {
                    chosen = sel.selectedOptions[0];
                } else if (typeof sel.selectedIndex === 'number' && sel.selectedIndex >= 0 && opts[sel.selectedIndex]) {
                    chosen = opts[sel.selectedIndex];
                } else if (sel.value !== undefined && sel.value !== '') {
                    chosen = opts.find(o => String(o.value ?? o.getAttribute?.('value') ?? '') === String(sel.value));
                } else {
                    chosen = opts.find(o => o.selected || o.getAttribute?.('selected') !== null);
                }
                const val = chosen ? String(chosen.value ?? chosen.getAttribute?.('value') ?? '') : '';
                if (chosen && val !== '') {
                    worldName = String(chosen.textContent || '').trim();
                }
            }
        }

        if (!worldName) {
            try {
                const $ = jQueryRef?.();
                if (typeof $ === 'function') {
                    const $opt = $('#world_editor_select option:selected');
                    if ($opt?.length && typeof $opt.text === 'function') {
                        const val = typeof $opt.val === 'function' ? String($opt.val() ?? '') : '';
                        if (val !== '') {
                            worldName = String($opt.text() || '').trim();
                        }
                    }
                }
            } catch {
                // Ignore jQuery lookup fallback errors
            }
        }

        return { worldName, drawerOpen };
    }

    function onEvent(eventKey, handler) {
        const ctx = getContext();
        const es = ctx?.eventSource;
        if (!es || typeof es.on !== 'function') return () => {};
        const eventName = ctx?.eventTypes?.[eventKey]
            ?? ctx?.event_types?.[eventKey]
            ?? eventKey.toLowerCase();
        es.on(eventName, handler);
        return () => {
            if (typeof es.removeListener === 'function') {
                es.removeListener(eventName, handler);
            } else if (typeof es.off === 'function') {
                es.off(eventName, handler);
            }
        };
    }

    // ==========================================
    // Persistent Entry Count Cache
    // ==========================================

    let entryCountsLoaded = false;
    let entryCountsMap = Object.create(null);

    function ensureEntryCountCache() {
        if (entryCountsLoaded) return;
        entryCountsLoaded = true;
        try {
            const raw = getBackingStorage()?.getItem(ENTRY_COUNT_STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    for (const [k, v] of Object.entries(parsed)) {
                        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
                            entryCountsMap[k] = v;
                        }
                    }
                }
            }
        } catch {
            entryCountsMap = Object.create(null);
        }
    }

    function persistEntryCountCache() {
        try {
            getBackingStorage()?.setItem(ENTRY_COUNT_STORAGE_KEY, JSON.stringify(entryCountsMap));
        } catch {
            // Quota or private mode; in-memory cache still serves the session
        }
    }

    function getCachedEntryCount(worldName) {
        ensureEntryCountCache();
        return Object.hasOwn(entryCountsMap, worldName) ? entryCountsMap[worldName] : null;
    }

    function setCachedEntryCount(worldName, count) {
        if (!worldName || typeof count !== 'number' || !Number.isFinite(count)) return;
        ensureEntryCountCache();
        entryCountsMap[worldName] = count;
        persistEntryCountCache();
    }

    function removeCachedEntryCount(worldName) {
        ensureEntryCountCache();
        if (Object.hasOwn(entryCountsMap, worldName)) {
            delete entryCountsMap[worldName];
            persistEntryCountCache();
        }
    }

    function renameCachedEntryCount(oldName, newName) {
        ensureEntryCountCache();
        if (Object.hasOwn(entryCountsMap, oldName)) {
            entryCountsMap[newName] = entryCountsMap[oldName];
            delete entryCountsMap[oldName];
            persistEntryCountCache();
        }
    }

    // ==========================================
    // Extension Settings
    // ==========================================

    function getSettings() {
        const ctx = getContext();
        const ext = ctx?.extensionSettings?.[SETTINGS_KEY];
        return {
            showTopBarButton: ext?.showTopBarButton !== false,
            sidebarWidth: typeof ext?.sidebarWidth === 'number' ? ext.sidebarWidth : 310,
            sidebarCollapsed: Boolean(ext?.sidebarCollapsed),
            entrySort: typeof ext?.entrySort === 'string' ? ext.entrySort : 'order',
        };
    }

    function updateSettings(patch = {}) {
        const ctx = getContext();
        if (!ctx?.extensionSettings) return;
        ctx.extensionSettings[SETTINGS_KEY] ??= {};
        Object.assign(ctx.extensionSettings[SETTINGS_KEY], patch);
        ctx.saveSettingsDebounced?.();
    }

    // ==========================================
    // World Info File CRUD + Native Cache Sync
    // ==========================================

    async function listWorlds() {
        try {
            const resp = await apiPost('api/worldinfo/list', {});
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data)) {
                    return data
                        .map(item => {
                            if (typeof item === 'string') {
                                const id = item.replace(/\.json$/i, '');
                                return { file_id: id, name: id, extensions: {} };
                            }
                            const id = String(item?.file_id ?? item?.name ?? '').replace(/\.json$/i, '');
                            return {
                                file_id: id,
                                name: item?.name || id,
                                extensions: item?.extensions || {},
                            };
                        })
                        .filter(item => item.file_id);
                }
            }
        } catch (err) {
            console.error('[ST-Lorebook-Manager] listWorlds API failed, trying world_names fallback:', err);
        }

        // Fallback to world-info.js world_names if list endpoint is unavailable
        try {
            const mod = await getWorldModule();
            if (Array.isArray(mod?.world_names)) {
                return mod.world_names
                    .map(n => String(n || '').replace(/\.json$/i, ''))
                    .filter(Boolean)
                    .map(id => ({ file_id: id, name: id, extensions: {} }));
            }
        } catch {
            // Ignore
        }
        return [];
    }

    async function getWorldData(worldName, { preferLiveNativeEditor = false } = {}) {
        if (!worldName) return null;
        try {
            const resp = await apiPost('api/worldinfo/get', { name: worldName });
            if (!resp.ok) return null;
            const data = await resp.json();
            if (data && typeof data === 'object') {
                if (preferLiveNativeEditor && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
                    try {
                        const mod = await getWorldModule();
                        const cached = readWorldFromNativeCache(mod, worldName);
                        if (cached?.entries && typeof cached.entries === 'object') {
                            for (const [k, entry] of Object.entries(data.entries)) {
                                const liveEntry = cached.entries[k];
                                if (entry && typeof entry === 'object' && liveEntry && Number.isFinite(Number(liveEntry.displayIndex))) {
                                    entry.displayIndex = Number(liveEntry.displayIndex);
                                }
                            }
                        }
                    } catch {
                        // Non-fatal: disk data remains authoritative fallback
                    }
                }
                const count = data.entries && typeof data.entries === 'object'
                    ? Object.keys(data.entries).length
                    : 0;
                setCachedEntryCount(worldName, count);
            }
            return data;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] getWorldData error:', err);
            return null;
        }
    }

    async function saveWorldData(worldName, worldData, { refreshListUI = false } = {}) {
        if (!worldName || !worldData || typeof worldData !== 'object') return false;
        const prepared = prepareWorldForSave(worldData);
        try {
            const resp = await apiPost('api/worldinfo/edit', {
                name: worldName,
                data: prepared,
            });
            if (!resp.ok) return false;

            const count = Object.keys(prepared.entries || {}).length;
            setCachedEntryCount(worldName, count);

            try {
                const mod = await getWorldModule();
                syncWorldInfoCache(mod, worldName, prepared);
                if (refreshListUI) {
                    await mod?.updateWorldInfoList?.();
                }
                const { worldName: openEditorWorld } = getNativeEditorState();
                if (openEditorWorld && openEditorWorld === worldName) {
                    if (typeof mod?.showWorldEditor === 'function') {
                        await mod.showWorldEditor(worldName);
                    } else if (typeof document !== 'undefined') {
                        document.getElementById?.('world_refresh')?.click?.();
                    }
                }
            } catch (err) {
                console.warn('[ST-Lorebook-Manager] world-info.js sync warning:', err);
            }

            emitWorldInfoUpdated(worldName, prepared);
            return true;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] saveWorldData error:', err);
            return false;
        }
    }

    async function createWorld(worldName, initialData = { entries: {} }) {
        if (!worldName) return false;
        const payload = initialData && typeof initialData === 'object'
            ? initialData
            : { entries: {} };
        return saveWorldData(worldName, payload, { refreshListUI: true });
    }

    async function importWorld(worldName, worldData) {
        if (!worldName || !worldData || typeof worldData !== 'object') return false;
        return saveWorldData(worldName, worldData, { refreshListUI: true });
    }

    // ==========================================
    // Global, Persona, Group & Aux Lorebooks
    // ==========================================

    async function getGlobalWorlds() {
        try {
            const mod = await getWorldModule();
            if (Array.isArray(mod?.selected_world_info)) {
                return [...mod.selected_world_info];
            }
            if (Array.isArray(mod?.world_info?.globalSelect)) {
                return [...mod.world_info.globalSelect];
            }
        } catch {
            // Fall through to context settings
        }
        const ctx = getContext();
        const gs = ctx?.extensionSettings?.world_info?.globalSelect;
        return Array.isArray(gs) ? [...gs] : [];
    }

    function refreshSelect2Widget(selector, values) {
        try {
            const $ = jQueryRef?.();
            if (typeof $ === 'function') {
                const $el = $(selector);
                if ($el.length) {
                    $el.val(values);
                    $el.trigger('change.select2');
                    return;
                }
            }
            if (typeof document !== 'undefined') {
                const el = document.querySelector(selector);
                if (el && el.tagName === 'SELECT') {
                    const set = new Set(values);
                    for (const opt of el.options) {
                        opt.selected = set.has(opt.value) || set.has(opt.textContent);
                    }
                }
            }
        } catch {
            // Non-fatal UI sync best-effort
        }
    }

    async function setWorldGlobalEnabled(worldName, enabled) {
        if (!worldName) return false;
        try {
            const mod = await getWorldModule();
            const ctx = getContext();
            const list = mod?.selected_world_info;
            if (!Array.isArray(list)) return false;

            const idx = list.indexOf(worldName);
            if (enabled && idx === -1) {
                list.push(worldName);
            } else if (!enabled && idx !== -1) {
                list.splice(idx, 1);
            }

            if (mod.world_info && typeof mod.world_info === 'object') {
                mod.world_info.globalSelect = [...list];
            }

            refreshSelect2Widget('#world_info', [...list]);
            ctx?.saveSettingsDebounced?.();
            emitWorldInfoUpdated(worldName, null);
            return true;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] setWorldGlobalEnabled error:', err);
            return false;
        }
    }

    function getPersonaAndGroupOccupancy() {
        const ctx = getContext();
        const personaMap = new Map(); // worldName -> string[] of persona names
        const groupMap = new Map();   // worldName -> string[] of group names

        const addRef = (map, world, label) => {
            if (!world || typeof world !== 'string') return;
            if (!map.has(world)) map.set(world, []);
            const arr = map.get(world);
            if (!arr.includes(label)) arr.push(label);
        };

        const pu = ctx?.powerUserSettings;
        if (pu && typeof pu === 'object') {
            const personasDict = pu.personas && typeof pu.personas === 'object' ? pu.personas : {};
            const descDict = pu.persona_descriptions && typeof pu.persona_descriptions === 'object'
                ? pu.persona_descriptions
                : {};

            for (const [avatarKey, desc] of Object.entries(descDict)) {
                const book = desc?.lorebook;
                if (book) {
                    const pName = personasDict[avatarKey] || avatarKey;
                    addRef(personaMap, book, pName);
                }
            }

            if (typeof pu.persona_description_lorebook === 'string' && pu.persona_description_lorebook) {
                const activeBook = pu.persona_description_lorebook;
                if (!personaMap.has(activeBook)) {
                    addRef(personaMap, activeBook, '当前 Persona');
                }
            }
        }

        const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
        for (const g of groups) {
            if (!g || typeof g !== 'object') continue;
            const gName = g.name || g.id || '群聊';
            const gWorld = g.chat_metadata?.world_info || g.world || '';
            if (gWorld) {
                addRef(groupMap, gWorld, gName);
            }
        }

        return { personaMap, groupMap };
    }

    function sweepPersonaWorlds(oldName, newName = '') {
        const ctx = getContext();
        const pu = ctx?.powerUserSettings;
        if (!pu || typeof pu !== 'object' || !oldName) return 0;
        let touched = 0;

        if (pu.persona_description_lorebook === oldName) {
            pu.persona_description_lorebook = newName;
            touched++;
        }

        if (pu.persona_descriptions && typeof pu.persona_descriptions === 'object') {
            for (const desc of Object.values(pu.persona_descriptions)) {
                if (desc && typeof desc === 'object' && desc.lorebook === oldName) {
                    desc.lorebook = newName;
                    touched++;
                }
            }
        }

        if (touched > 0) {
            ctx?.saveSettingsDebounced?.();
        }
        return touched;
    }

    async function sweepGlobalWorlds(oldName, newName = '') {
        try {
            const mod = await getWorldModule();
            const list = mod?.selected_world_info;
            if (!Array.isArray(list) || !oldName) return false;
            const idx = list.indexOf(oldName);
            if (idx === -1) return false;

            if (newName) {
                if (list.includes(newName)) list.splice(idx, 1);
                else list[idx] = newName;
            } else {
                list.splice(idx, 1);
            }

            if (mod.world_info && typeof mod.world_info === 'object') {
                mod.world_info.globalSelect = [...list];
            }
            refreshSelect2Widget('#world_info', [...list]);
            getContext()?.saveSettingsDebounced?.();
            return true;
        } catch {
            return false;
        }
    }

    // ==========================================
    // Additional Lorebooks (world_info.charLore)
    // ==========================================

    async function getAllCharLore() {
        try {
            const mod = await getWorldModule();
            const list = mod?.world_info?.charLore;
            return Array.isArray(list) ? deepClone(list) : [];
        } catch {
            return [];
        }
    }

    async function getCharacterAdditionalWorlds(avatar) {
        const key = stripAvatarExt(avatar);
        if (!key) return [];
        const all = await getAllCharLore();
        const entry = all.find(e => e?.name === key);
        return normalizeBookList(entry?.extraBooks);
    }

    function syncActiveCharacterAuxUI(avatar, nextBooks) {
        const ctx = getContext();
        const activeChar = ctx?.characters?.[ctx?.characterId];
        if (!activeChar || activeChar.avatar !== avatar) return;
        refreshSelect2Widget('#character_extra_world', nextBooks);
    }

    async function setCharacterAdditionalWorlds(avatar, books) {
        const key = stripAvatarExt(avatar);
        if (!key) return false;
        try {
            const mod = await getWorldModule();
            const wi = mod?.world_info;
            if (!wi || typeof wi !== 'object') return false;
            const next = normalizeBookList(books);
            const charLore = Array.isArray(wi.charLore) ? wi.charLore : (wi.charLore = []);
            const idx = charLore.findIndex(e => e?.name === key);
            if (next.length === 0) {
                if (idx !== -1) charLore.splice(idx, 1);
            } else if (idx === -1) {
                charLore.push({ name: key, extraBooks: next });
            } else {
                charLore[idx] = { ...charLore[idx], extraBooks: next };
            }
            syncActiveCharacterAuxUI(avatar, next);
            getContext()?.saveSettingsDebounced?.();
            return true;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] setCharacterAdditionalWorlds error:', err);
            return false;
        }
    }

    async function sweepCharLore(oldName, newName = '') {
        if (!oldName) return 0;
        try {
            const mod = await getWorldModule();
            const charLore = mod?.world_info?.charLore;
            if (!Array.isArray(charLore)) return 0;
            const ctx = getContext();
            const activeAvatar = ctx?.characters?.[ctx?.characterId]?.avatar || '';
            const activeKey = stripAvatarExt(activeAvatar);
            let touched = 0;

            for (let i = charLore.length - 1; i >= 0; i--) {
                const entry = charLore[i];
                if (!Array.isArray(entry?.extraBooks) || !entry.extraBooks.includes(oldName)) continue;
                const mapped = newName
                    ? normalizeBookList(entry.extraBooks.map(b => (b === oldName ? newName : b)))
                    : normalizeBookList(entry.extraBooks.filter(b => b !== oldName));
                if (mapped.length === 0) {
                    charLore.splice(i, 1);
                } else {
                    entry.extraBooks = mapped;
                }
                if (activeKey && entry.name === activeKey) {
                    syncActiveCharacterAuxUI(activeAvatar, mapped);
                }
                touched++;
            }

            if (touched > 0) {
                ctx?.saveSettingsDebounced?.();
            }
            return touched;
        } catch {
            return 0;
        }
    }

    // ==========================================
    // Delete & Rename World (with Full Sweeps)
    // ==========================================

    async function deleteWorld(worldName) {
        if (!worldName) return { ok: false };
        try {
            const resp = await apiPost('api/worldinfo/delete', { name: worldName });
            if (!resp.ok) return { ok: false };

            removeCachedEntryCount(worldName);

            const globalRemoved = await sweepGlobalWorlds(worldName, '');
            const auxRemoved = await sweepCharLore(worldName, '');
            const personaRemoved = sweepPersonaWorlds(worldName, '');

            try {
                const mod = await getWorldModule();
                syncWorldInfoCache(mod, worldName, null);
                await mod?.updateWorldInfoList?.();
            } catch (err) {
                console.warn('[ST-Lorebook-Manager] deleteWorld cache/list sync warning:', err);
            }

            emitWorldInfoUpdated(worldName, null);
            return { ok: true, globalRemoved, auxRemoved, personaRemoved };
        } catch (err) {
            console.error('[ST-Lorebook-Manager] deleteWorld error:', err);
            return { ok: false };
        }
    }

    async function renameWorld(oldName, newName, workingData = null) {
        if (!oldName || !newName || oldName === newName) return { ok: false, reason: 'invalid' };
        const existing = await listWorlds();
        if (existing.some(w => w.file_id.toLowerCase() === newName.toLowerCase() && w.file_id.toLowerCase() !== oldName.toLowerCase())) {
            return { ok: false, reason: 'exists' };
        }

        const sourceData = workingData ? deepClone(workingData) : await getWorldData(oldName);
        if (!sourceData) return { ok: false, reason: 'read_failed' };
        if (sourceData.name !== undefined) sourceData.name = newName;

        const saved = await saveWorldData(newName, sourceData, { refreshListUI: false });
        if (!saved) return { ok: false, reason: 'write_failed' };

        if (oldName.toLowerCase() !== newName.toLowerCase()) {
            await apiPost('api/worldinfo/delete', { name: oldName }).catch(() => {});
        }

        renameCachedEntryCount(oldName, newName);

        const globalUpdated = await sweepGlobalWorlds(oldName, newName);
        const auxUpdated = await sweepCharLore(oldName, newName);
        const personaUpdated = sweepPersonaWorlds(oldName, newName);

        try {
            const mod = await getWorldModule();
            if (oldName !== newName) syncWorldInfoCache(mod, oldName, null);
            syncWorldInfoCache(mod, newName, sourceData);
            await mod?.updateWorldInfoList?.();
        } catch (err) {
            console.warn('[ST-Lorebook-Manager] renameWorld sync warning:', err);
        }

        emitWorldInfoUpdated(oldName, null);
        emitWorldInfoUpdated(newName, sourceData);

        return { ok: true, globalUpdated, auxUpdated, personaUpdated };
    }

    // ==========================================
    // Characters & Primary Lorebook Links
    // ==========================================

    function getCharacters() {
        const ctx = getContext();
        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        const tagMap = ctx?.tagMap && typeof ctx.tagMap === 'object' ? ctx.tagMap : {};
        const tagDefs = Array.isArray(ctx?.tags) ? ctx.tags : [];
        const tagNameById = new Map(tagDefs.map(t => [t.id, t.name]));

        return chars
            .filter(c => c && c.avatar)
            .map((c, index) => {
                const uiTagIds = Array.isArray(tagMap[c.avatar]) ? tagMap[c.avatar] : [];
                const uiTags = uiTagIds.map(id => tagNameById.get(id)).filter(Boolean);
                const cardTags = Array.isArray(c.tags) ? c.tags : (Array.isArray(c.data?.tags) ? c.data.tags : []);
                const mergedTags = [...new Set([...uiTags, ...cardTags].filter(Boolean))];
                return {
                    index,
                    avatar: c.avatar,
                    name: c.name || stripAvatarExt(c.avatar),
                    world: c.data?.extensions?.world || '',
                    shallow: Boolean(c.shallow),
                    fav: Boolean(c.fav || c.data?.extensions?.fav),
                    tags: mergedTags,
                    thumbnail: ctx?.getThumbnailUrl?.('avatar', c.avatar) || '',
                };
            });
    }

    function getAllCharacterTags() {
        const ctx = getContext();
        const tagDefs = Array.isArray(ctx?.tags) ? ctx.tags : [];
        const names = new Set(tagDefs.map(t => t?.name).filter(Boolean));
        for (const c of getCharacters()) {
            for (const t of c.tags) names.add(t);
        }
        return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    }

    async function setCharacterPrimaryWorld(avatar, worldName) {
        if (!avatar) return false;
        const ctx = getContext();
        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        const chid = chars.findIndex(c => c?.avatar === avatar);
        let charObj = chid >= 0 ? chars[chid] : null;

        try {
            // Hydrate single character first if ST lazy-loading left it shallow
            if (charObj?.shallow && typeof ctx?.unshallowCharacter === 'function') {
                await ctx.unshallowCharacter(String(chid));
                charObj = ctx.characters?.[chid] || charObj;
            }

            const nextWorld = worldName || '';
            const resp = await apiPost('api/characters/merge-attributes', {
                avatar,
                data: {
                    extensions: {
                        world: nextWorld,
                    },
                },
            });
            if (!resp.ok) return false;

            if (charObj) {
                charObj.data ??= {};
                charObj.data.extensions ??= {};
                charObj.data.extensions.world = nextWorld;
            }

            if (chid >= 0 && String(ctx?.characterId) === String(chid)) {
                try {
                    const $ = jQueryRef?.();
                    if (typeof $ === 'function') {
                        $('#character_world').val(nextWorld);
                    }
                    if (typeof document !== 'undefined') {
                        const el = document.getElementById('character_world');
                        if (el) el.value = nextWorld;
                    }
                } catch {
                    // Best-effort UI sync
                }
            }

            const eventName = ctx?.eventTypes?.CHARACTER_EDITED
                ?? ctx?.event_types?.CHARACTER_EDITED
                ?? 'character_edited';
            ctx?.eventSource?.emit?.(eventName, { detail: { id: chid, character: charObj } });
            return true;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] setCharacterPrimaryWorld error:', err);
            return false;
        }
    }

    // ==========================================
    // Single-Chat Lorebook Bindings (`chat_metadata.world_info`)
    // ==========================================

    function isChatOpenInST(avatar, fileName) {
        const target = String(fileName || '').replace(/\.jsonl$/i, '');
        if (!avatar || !target) return false;
        try {
            const ctx = getContext();
            if (!ctx || ctx.groupId) return false;
            const activeChar = ctx.characters?.[ctx.characterId];
            if (!activeChar || activeChar.avatar !== avatar) return false;
            const activeChat = String(ctx.chatId || ctx.getCurrentChatId?.() || '').replace(/\.jsonl$/i, '');
            return Boolean(activeChat) && activeChat === target;
        } catch {
            return false;
        }
    }

    async function listAllChatsWithMeta() {
        try {
            const resp = await apiPost('api/chats/recent', { metadata: true });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const recent = await resp.json();
            if (!Array.isArray(recent)) return [];
            const charByAvatar = new Map(getCharacters().map(c => [c.avatar, c]));
            const out = [];
            for (const chat of recent) {
                if (chat?.group || !chat?.avatar) continue;
                const world = chat.chat_metadata?.[CHAT_LORE_KEY];
                if (!world) continue;
                const char = charByAvatar.get(chat.avatar);
                out.push({
                    avatar: chat.avatar,
                    charName: char?.name || stripAvatarExt(chat.avatar),
                    file_name: chat.file_name,
                    last_mes: chat.last_mes,
                    chat_items: chat.chat_items || 0,
                    world,
                });
            }
            return out;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] listAllChatsWithMeta error:', err);
            throw err;
        }
    }

    async function listCharacterChats(avatar) {
        if (!avatar) return [];
        try {
            const resp = await apiPost('api/characters/chats', {
                avatar_url: avatar,
                metadata: true,
            });
            if (!resp.ok) return [];
            const chats = await resp.json();
            if (!Array.isArray(chats)) return [];
            chats.sort((a, b) => {
                const da = a.last_mes ? new Date(a.last_mes).getTime() : 0;
                const db = b.last_mes ? new Date(b.last_mes).getTime() : 0;
                return db - da;
            });
            return chats;
        } catch (err) {
            console.error('[ST-Lorebook-Manager] listCharacterChats error:', err);
            return [];
        }
    }

    async function setChatBoundWorld(charRef, chatFile, worldName) {
        const avatar = charRef?.avatar;
        const chName = charRef?.name || stripAvatarExt(avatar);
        const fileName = String(chatFile || '').replace(/\.jsonl$/i, '');
        if (!avatar || !fileName) return { ok: false, reason: 'invalid' };

        if (isChatOpenInST(avatar, fileName)) {
            return { ok: false, reason: 'open_in_st' };
        }

        try {
            const readChat = async () => {
                const resp = await apiPost('api/chats/get', {
                    ch_name: chName,
                    file_name: fileName,
                    avatar_url: avatar,
                });
                if (!resp.ok) return null;
                const messages = await resp.json();
                return Array.isArray(messages) ? messages : null;
            };

            const messages = await readChat();
            if (!messages || !messages.length) return { ok: false, reason: 'read_failed' };

            const header = messages[0];
            if (!header || typeof header !== 'object' || !header.chat_metadata) {
                return { ok: false, reason: 'no_header' };
            }

            const sigBefore = chatSignature(messages);
            if (worldName) header.chat_metadata[CHAT_LORE_KEY] = worldName;
            else delete header.chat_metadata[CHAT_LORE_KEY];

            // Integrity re-read guard: abort if ST appended/edited messages concurrently
            const fresh = await readChat();
            if (!fresh || chatSignature(fresh) !== sigBefore) {
                return { ok: false, reason: 'concurrent_change' };
            }

            const saveResp = await apiPost('api/chats/save', {
                ch_name: chName,
                file_name: fileName,
                avatar_url: avatar,
                chat: messages,
            });
            return { ok: saveResp.ok, reason: saveResp.ok ? '' : 'save_failed' };
        } catch (err) {
            console.error('[ST-Lorebook-Manager] setChatBoundWorld error:', err);
            return { ok: false, reason: 'exception' };
        }
    }

    // ==========================================
    // Async Token Counting (with LRU Memo)
    // ==========================================

    async function countTokens(text) {
        const str = String(text ?? '');
        if (!str.trim()) return 0;
        if (tokenMemo.has(str)) return tokenMemo.get(str);

        let count = null;
        const ctx = getContext();
        if (typeof ctx?.getTokenCountAsync === 'function') {
            try {
                const res = await ctx.getTokenCountAsync(str);
                if (typeof res === 'number' && Number.isFinite(res) && res >= 0) {
                    count = res;
                }
            } catch {
                // Fall back to local estimator
            }
        }
        if (count === null) {
            count = estimateTokens(str);
        }

        if (tokenMemo.size >= TOKEN_MEMO_MAX) {
            const oldestKey = tokenMemo.keys().next().value;
            tokenMemo.delete(oldestKey);
        }
        tokenMemo.set(str, count);
        return count;
    }

    return {
        getContext,
        fetchRaw,
        apiPost,
        onEvent,
        emitWorldInfoUpdated,
        isSelfEmittingWorldUpdate,
        getNativeEditorState,
        getSettings,
        updateSettings,
        getCachedEntryCount,
        setCachedEntryCount,
        removeCachedEntryCount,
        listWorlds,
        getWorldData,
        saveWorldData,
        createWorld,
        importWorld,
        deleteWorld,
        renameWorld,
        getGlobalWorlds,
        setWorldGlobalEnabled,
        getPersonaAndGroupOccupancy,
        getAllCharLore,
        getCharacterAdditionalWorlds,
        setCharacterAdditionalWorlds,
        getCharacters,
        getAllCharacterTags,
        setCharacterPrimaryWorld,
        isChatOpenInST,
        listAllChatsWithMeta,
        listCharacterChats,
        setChatBoundWorld,
        countTokens,
    };
}
