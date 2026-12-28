// Main Two-Column Lorebook Workbench Controller for ST-Lorebook-Manager.
// Pure native DOM (zero iframe, zero AI/scraper bloat, 100% `slm-*` namespace).

import { compareNatural, debounce, deepClone, esc, estimateTokens, isIncompleteRegexToken, sanitizeWorldName, splitKeywordTokens, uidKey } from './utils.js';
import {
    LOGIC_OPTIONS,
    MATCH_SOURCES,
    NULLABLE_NUMBERS,
    POSITION_OPTIONS,
    POSITION_SHORT,
    ROLE_OPTIONS,
    TRIGGER_OPTIONS,
    TRISTATE_OPTIONS,
    allocateNextDisplayIndex,
    allocateNextUid,
    applyBatchPatchToEntries,
    compareEntriesCustom,
    compileSearchMatcher,
    entryMatchesSearch,
    extractImportedWorld,
    matchEntryDetails,
    newEntry,
    normalizeCharacterFilter,
    normalizeWorldData,
    reorderEntriesCustom,
    transferEntriesBetweenWorlds,
} from './schema.js';
import {
    batchEditEntriesDialog,
    choiceDialog,
    confirmDialog,
    disposeAllDialogs,
    editWorldTagsDialog,
    hasOpenSubModal,
    moveWorldFolderDialog,
    openBindingModal,
    pickTargetWorldDialog,
    promptDialog,
    showToast,
} from './dialogs.js';

function findByUid(root, selectorPrefix, keyStr) {
    if (!root) return null;
    if (typeof globalThis.CSS?.escape === 'function') {
        return root.querySelector(`${selectorPrefix}[data-uid="${globalThis.CSS.escape(keyStr)}"]`);
    }
    return [...root.querySelectorAll(`${selectorPrefix}[data-uid]`)].find(el => el.dataset.uid === keyStr) || null;
}

function entryState(entry) {
    return entry?.constant ? 'constant' : entry?.vectorized ? 'vectorized' : 'normal';
}

function entryTitle(entry) {
    if (entry?.comment && String(entry.comment).trim()) return String(entry.comment).trim();
    if (Array.isArray(entry?.key) && entry.key.length) return entry.key.slice(0, 3).join(', ');
    return '未命名条目';
}

function tristateValue(v) {
    if (v === null || v === undefined) return '';
    return v ? 'true' : 'false';
}

export function createLorebookManager({ adapter, folderStore, onOpenChange = null }) {
    let rootEl = null;
    let isOpenFlag = false;
    let disposed = false;

    // World list & relationship state
    let worldsList = [];
    let globalWorldsSet = new Set();
    let primaryMap = new Map();  // worldName -> [{ avatar, name, thumbnail }]
    let auxMap = new Map();      // worldName -> [{ avatar, name, thumbnail }]
    let personaMap = new Map();  // worldName -> string[]
    let groupMap = new Map();    // worldName -> string[]
    let chatBoundMap = new Map();// worldName -> [{ avatar, charName, file_name, chat_items }]
    let chatIndexLoaded = false;
    let chatIndexLoading = false;
    let chatIndexFailed = false;
    let chatIndexToken = 0;
    let backfillToken = 0;

    // Sidebar filter & organization state
    let worldSearch = '';
    let worldSort = 'name';
    let fullTextMode = false;
    let fullTextSearching = false;
    let fullTextProgress = '';
    let fullTextRunId = 0;
    let fullTextHitsMap = new Map(); // worldName -> [{ uid, title, field, snippet }]
    const fullTextWorldCache = new Map(); // worldName -> normalizedWorldData

    const selectedWorldTags = new Set();
    let untaggedOnly = false;
    let worldTagMatch = 'all';
    let tagFilterOpen = false;
    let tagFilterSearch = '';
    let folderLoadError = false;
    let creatingNewWorld = false;
    let worldBatchMode = false;
    const selectedWorlds = new Set();
    let lastClickedWorldId = null;

    // Active world editor state
    let selectSeq = 0;
    let currentWorld = null;
    let workingWorld = null;
    let diskSnapshot = '';
    let originalTopSnapshot = '';
    let originalEntrySnapshots = new Map(); // keyStr -> JSON string
    let dirtyEntryKeys = new Set();
    let topLevelDirty = false;
    let dirty = false;

    // Entries view state
    const VALID_ENTRY_SORTS = new Set(['custom', 'order', 'uid', 'title', 'position', 'tokens']);
    let entrySearch = '';
    const initialSortPref = adapter.getSettings?.()?.entrySort;
    let entrySort = VALID_ENTRY_SORTS.has(initialSortPref) ? initialSortPref : 'order';
    const expandedUids = new Set();
    const advancedUids = new Set();
    const selectedEntryKeys = new Set();
    let lastClickedEntryKey = null;
    const entryTokenMap = new Map(); // keyStr -> token count
    let tokenCalcSeq = 0;
    let activeEntryDrag = null;
    let pendingLiveNativeWorld = '';

    // Event unsubscribers
    const unsubscribers = [];
    let closingHostPanels = false;
    let handlingHostDrawerOpen = false;
    let hostDrawerObserver = null;
    let viewportListenersAttached = false;

    function isElementVisible(el) {
        if (!el) return false;
        if (typeof globalThis.getComputedStyle === 'function') {
            try {
                const st = globalThis.getComputedStyle(el);
                return st.display !== 'none' && st.visibility !== 'hidden';
            } catch { /* fallback below */ }
        }
        return el.style?.display ? el.style.display !== 'none' : false;
    }

    function syncWorkbenchViewportBounds() {
        if (!rootEl || typeof document === 'undefined') return;
        const winH = Number(globalThis.window?.innerHeight ?? globalThis.innerHeight ?? 0);
        const barEl = document.getElementById('top-settings-holder') || document.getElementById('top-bar');
        const clearOffsets = () => {
            if (typeof rootEl.style?.removeProperty === 'function') {
                rootEl.style.removeProperty('--slm-top-offset');
                rootEl.style.removeProperty('--slm-bottom-offset');
            } else {
                rootEl.style?.setProperty?.('--slm-top-offset', '');
                rootEl.style?.setProperty?.('--slm-bottom-offset', '');
            }
        };

        if (!barEl || typeof barEl.getBoundingClientRect !== 'function' || !(winH > 0)) {
            clearOffsets();
            return;
        }

        const rect = barEl.getBoundingClientRect();
        if (!(rect.height > 0)) {
            clearOffsets();
            return;
        }

        if (rect.top <= 8 && rect.bottom > 0 && rect.bottom < winH * 0.4) {
            rootEl.style.setProperty('--slm-top-offset', `${Math.round(rect.bottom)}px`);
            rootEl.style.setProperty('--slm-bottom-offset', '0px');
        } else if (rect.top >= winH * 0.6 && rect.top < winH) {
            rootEl.style.setProperty('--slm-top-offset', '0px');
            rootEl.style.setProperty('--slm-bottom-offset', `${Math.max(0, Math.round(winH - rect.top))}px`);
        } else {
            clearOffsets();
        }
    }

    const onViewportResize = () => {
        if (isOpenFlag) syncWorkbenchViewportBounds();
    };

    function attachViewportListeners() {
        if (viewportListenersAttached) return;
        if (typeof globalThis.addEventListener === 'function') {
            globalThis.addEventListener('resize', onViewportResize);
        }
        if (typeof globalThis.visualViewport?.addEventListener === 'function') {
            globalThis.visualViewport.addEventListener('resize', onViewportResize);
        }
        viewportListenersAttached = true;
    }

    function detachViewportListeners() {
        if (!viewportListenersAttached) return;
        if (typeof globalThis.removeEventListener === 'function') {
            globalThis.removeEventListener('resize', onViewportResize);
        }
        if (typeof globalThis.visualViewport?.removeEventListener === 'function') {
            globalThis.visualViewport.removeEventListener('resize', onViewportResize);
        }
        viewportListenersAttached = false;
    }

    function closeSingleDrawerElement(panel) {
        if (!panel) return;
        const drawer = panel.closest?.('.drawer');
        const toggle = drawer?.querySelector?.('.drawer-toggle') || drawer?.querySelector?.('.drawer-icon');
        if (toggle && typeof toggle.click === 'function') {
            toggle.click();
        }
        if (panel.classList?.contains('openDrawer')) {
            panel.classList.remove('openDrawer');
            const icon = drawer?.querySelector?.('.drawer-icon');
            if (icon) {
                icon.classList.remove('openIcon');
                icon.classList.add('closedIcon');
            }
        }
    }

    function closeHostPanels() {
        if (typeof document === 'undefined' || closingHostPanels) return;
        closingHostPanels = true;
        try {
            const isMobileViewport = typeof globalThis.matchMedia === 'function'
                && globalThis.matchMedia('(max-width: 1000px)').matches;

            document.querySelectorAll('.drawer-content.openDrawer').forEach(panel => {
                if (!isMobileViewport && panel.classList?.contains('pinnedOpen')) return;
                closeSingleDrawerElement(panel);
            });

            document.querySelectorAll(
                '#top-bar .openDrawer.interactable, #top-settings-holder .openDrawer.interactable, #top-bar .menu_button.openDrawer, #top-settings-holder .menu_button.openDrawer',
            ).forEach(el => {
                if (el.id === 'slm-topbar-btn' || el.closest?.('#slm-topbar-btn')) return;
                if (!isMobileViewport && el.classList?.contains('drawerPinnedOpen')) return;
                if (typeof el.click === 'function') el.click();
                if (el.classList?.contains('openDrawer')) el.classList.remove('openDrawer');
            });

            const charPopup = document.getElementById('character_popup');
            if (isElementVisible(charPopup)) {
                document.getElementById('character_cross')?.click?.();
            }

            if (isMobileViewport) {
                const floatingSelectors = [
                    ['#floatingPrompt', '#ANClose'],
                    ['#cfgConfig', '#CFGClose'],
                    ['#logprobsViewer', '#logprobsViewerClose'],
                ];
                for (const [panelSel, closeSel] of floatingSelectors) {
                    const el = document.querySelector(panelSel);
                    if (isElementVisible(el)) {
                        document.querySelector(closeSel)?.click?.();
                    }
                }
                document.querySelectorAll('#movingDivs > div').forEach(div => {
                    if (isElementVisible(div)) {
                        div.querySelector?.('.floating_panel_close, .dragClose')?.click?.();
                    }
                });
            }
        } finally {
            closingHostPanels = false;
        }
    }

    function ensureHostDrawerObserver() {
        if (hostDrawerObserver || typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) {
            return;
        }
        hostDrawerObserver = new MutationObserver(mutations => {
            if (!isOpenFlag || closingHostPanels || handlingHostDrawerOpen) return;
            for (const m of mutations) {
                const t = m.target;
                if (!t?.classList?.contains('openDrawer')) continue;
                if (t.id === 'slm-topbar-btn' || t.closest?.('#slm-topbar-btn') || t.closest?.('#slm-workbench')) continue;
                if (!t.classList.contains('drawer-content') && !t.id) continue;

                handlingHostDrawerOpen = true;
                (async () => {
                    try {
                        if (!isDirty()) {
                            await close({ force: true });
                        } else {
                            const closed = await close();
                            if (!closed) {
                                closingHostPanels = true;
                                try {
                                    closeSingleDrawerElement(t);
                                } finally {
                                    closingHostPanels = false;
                                }
                            }
                        }
                    } finally {
                        handlingHostDrawerOpen = false;
                    }
                })();
                return;
            }
        });
        hostDrawerObserver.observe(document.body, {
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
        });
    }

    function topSnapshotOf(worldObj) {
        if (!worldObj || typeof worldObj !== 'object') return '{}';
        const copy = { ...worldObj };
        delete copy.entries;
        return JSON.stringify(copy);
    }

    function resetSnapshotsFromWorking() {
        originalEntrySnapshots = new Map();
        dirtyEntryKeys = new Set();
        if (workingWorld?.entries) {
            for (const [k, e] of Object.entries(workingWorld.entries)) {
                originalEntrySnapshots.set(k, JSON.stringify(e));
            }
        }
        originalTopSnapshot = topSnapshotOf(workingWorld);
        topLevelDirty = false;
        dirty = false;
    }

    /**
     * Bidirectional dirty check: O(1) for single-entry edits, automatically clears `dirty`
     * back to `false` if the user reverts an edit to its original saved value!
     */
    function checkEntryDirty(keyStr) {
        if (!workingWorld?.entries) return;
        const k = uidKey(keyStr);
        const cur = workingWorld.entries[k];
        const orig = originalEntrySnapshots.get(k);
        if (!cur) {
            if (orig !== undefined) dirtyEntryKeys.add(k);
            else dirtyEntryKeys.delete(k);
        } else if (orig === undefined) {
            dirtyEntryKeys.add(k);
        } else if (JSON.stringify(cur) !== orig) {
            dirtyEntryKeys.add(k);
        } else {
            dirtyEntryKeys.delete(k);
        }
        topLevelDirty = topSnapshotOf(workingWorld) !== originalTopSnapshot;
        dirty = topLevelDirty || dirtyEntryKeys.size > 0;
        updateSaveButtonUI();
    }

    function recomputeAllDirty() {
        if (!workingWorld?.entries) {
            dirty = false;
            dirtyEntryKeys.clear();
            updateSaveButtonUI();
            return;
        }
        dirtyEntryKeys.clear();
        const curKeys = new Set(Object.keys(workingWorld.entries));
        for (const [k, orig] of originalEntrySnapshots.entries()) {
            if (!curKeys.has(k)) {
                dirtyEntryKeys.add(k);
            } else if (JSON.stringify(workingWorld.entries[k]) !== orig) {
                dirtyEntryKeys.add(k);
            }
        }
        for (const k of curKeys) {
            if (!originalEntrySnapshots.has(k)) dirtyEntryKeys.add(k);
        }
        topLevelDirty = topSnapshotOf(workingWorld) !== originalTopSnapshot;
        dirty = topLevelDirty || dirtyEntryKeys.size > 0;
        updateSaveButtonUI();
    }

    function isDirty() {
        return Boolean(dirty && currentWorld);
    }

    // ==========================================
    // Relationship Maps
    // ==========================================

    async function rebuildRelationships() {
        const chars = adapter.getCharacters();
        const charByAvatar = new Map(chars.map(c => [c.avatar, c]));

        primaryMap = new Map();
        for (const c of chars) {
            if (!c.world) continue;
            if (!primaryMap.has(c.world)) primaryMap.set(c.world, []);
            primaryMap.get(c.world).push({
                avatar: c.avatar,
                name: c.name,
                thumbnail: c.thumbnail,
            });
        }

        const charLore = await adapter.getAllCharLore();
        const stripExt = av => String(av || '').replace(/\.[^/.]+$/, '');
        const charByStem = new Map(chars.map(c => [stripExt(c.avatar), c]));
        auxMap = new Map();
        for (const row of charLore) {
            const c = charByStem.get(row?.name);
            if (!c || !Array.isArray(row?.extraBooks)) continue;
            for (const book of row.extraBooks) {
                if (!book) continue;
                if (!auxMap.has(book)) auxMap.set(book, []);
                const list = auxMap.get(book);
                if (!list.some(x => x.avatar === c.avatar)) {
                    list.push({
                        avatar: c.avatar,
                        name: c.name,
                        thumbnail: c.thumbnail,
                    });
                }
            }
        }

        const globals = await adapter.getGlobalWorlds();
        globalWorldsSet = new Set(globals);

        const occ = adapter.getPersonaAndGroupOccupancy();
        personaMap = occ.personaMap;
        groupMap = occ.groupMap;

        // Refresh character display names in chatBoundMap if already loaded
        if (chatIndexLoaded) {
            for (const list of chatBoundMap.values()) {
                for (const item of list) {
                    const ch = charByAvatar.get(item.avatar);
                    if (ch) item.charName = ch.name;
                }
            }
        }
    }

    async function ensureChatIndex({ force = false } = {}) {
        if (force) {
            chatIndexLoaded = false;
            chatIndexFailed = false;
            chatIndexLoading = false;
        }
        if (chatIndexLoaded || chatIndexLoading || chatIndexFailed) return;

        const token = ++chatIndexToken;
        chatIndexLoading = true;
        renderWorldList();

        try {
            const rows = await adapter.listAllChatsWithMeta();
            if (token !== chatIndexToken) return;
            chatBoundMap = new Map();
            for (const c of rows) {
                if (!chatBoundMap.has(c.world)) chatBoundMap.set(c.world, []);
                chatBoundMap.get(c.world).push(c);
            }
            chatIndexLoaded = true;
        } catch {
            if (token !== chatIndexToken) return;
            chatIndexFailed = true;
        } finally {
            if (token !== chatIndexToken) return;
            chatIndexLoading = false;
            renderWorldList();
            paintEditorHeaderMeta();
        }
    }

    function invalidateChatIndex() {
        ++chatIndexToken;
        chatIndexLoading = false;
        chatIndexLoaded = false;
        chatIndexFailed = false;
        chatBoundMap = new Map();
    }

    /**
     * Backfills entry counts ONLY for worlds not yet in persistent storage cache,
     * eliminating the N-world full JSON download storm on every open!
     */
    async function backfillUncachedEntryCounts() {
        const token = ++backfillToken;
        const missing = worldsList
            .map(w => w.file_id)
            .filter(id => adapter.getCachedEntryCount(id) === null);
        if (!missing.length) return;

        const CONCURRENCY = 3;
        let idx = 0;
        const worker = async () => {
            while (idx < missing.length) {
                if (token !== backfillToken || !isOpenFlag) return;
                const fileId = missing[idx++];
                if (adapter.getCachedEntryCount(fileId) !== null) continue;
                const data = await adapter.getWorldData(fileId);
                if (token !== backfillToken || !isOpenFlag) return;
                if (data && typeof data === 'object') {
                    fullTextWorldCache.set(fileId, normalizeWorldData(data));
                }
                renderWorldList();
            }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
    }

    function bindingCountsFor(fileId) {
        return {
            global: globalWorldsSet.has(fileId) ? 1 : 0,
            primary: (primaryMap.get(fileId) || []).length,
            additional: (auxMap.get(fileId) || []).length,
            chats: chatIndexLoaded ? (chatBoundMap.get(fileId) || []).length : null,
            persona: (personaMap.get(fileId) || []).length,
            group: (groupMap.get(fileId) || []).length,
        };
    }

    function totalUsageCount(fileId) {
        const b = bindingCountsFor(fileId);
        return b.global + b.primary + b.additional + (b.chats ?? 0) + b.persona + b.group;
    }

    // ==========================================
    // Cross-Lorebook Full-Text Search (方式 A)
    // ==========================================

    async function runFullTextSearch() {
        const q = worldSearch.trim();
        if (!fullTextMode || !q) {
            fullTextSearching = false;
            fullTextProgress = '';
            fullTextHitsMap = new Map();
            renderWorldList();
            return;
        }

        const matcher = compileSearchMatcher(q);
        if (!matcher) {
            fullTextHitsMap = new Map();
            renderWorldList();
            return;
        }

        const runId = ++fullTextRunId;
        fullTextSearching = true;
        fullTextHitsMap = new Map();

        const targets = worldsList.filter(w => worldMatchesTags(w));
        let completed = 0;
        fullTextProgress = `正在检索 0/${targets.length}…`;
        renderWorldList();

        const scanOne = (fileId, worldObj) => {
            const hits = [];
            for (const [k, entry] of Object.entries(worldObj?.entries || {})) {
                const detail = matchEntryDetails(entry, matcher);
                if (detail) {
                    hits.push({
                        uid: k,
                        displayUid: entry.uid,
                        title: entryTitle(entry),
                        field: detail.field,
                        snippet: detail.snippet,
                    });
                }
            }
            if (hits.length > 0) {
                fullTextHitsMap.set(fileId, hits);
            }
        };

        let idx = 0;
        const CONCURRENCY = 4;
        const worker = async () => {
            while (idx < targets.length) {
                if (runId !== fullTextRunId || !isOpenFlag) return;
                const w = targets[idx++];
                const fileId = w.file_id;
                let worldObj = (fileId === currentWorld && workingWorld)
                    ? workingWorld
                    : fullTextWorldCache.get(fileId);

                if (!worldObj) {
                    const raw = await adapter.getWorldData(fileId);
                    if (runId !== fullTextRunId || !isOpenFlag) return;
                    if (raw) {
                        worldObj = normalizeWorldData(raw);
                        fullTextWorldCache.set(fileId, worldObj);
                    }
                }
                if (worldObj) {
                    scanOne(fileId, worldObj);
                }
                completed++;
                fullTextProgress = `正在检索 ${completed}/${targets.length}…`;
                if (completed % 4 === 0 || completed === targets.length) {
                    renderWorldList();
                }
            }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, targets.length)) }, worker));
        if (runId !== fullTextRunId) return;
        fullTextSearching = false;
        fullTextProgress = '';
        renderWorldList();
    }

    const debouncedSidebarSearch = debounce(() => {
        if (fullTextMode && worldSearch.trim()) {
            runFullTextSearch();
        } else {
            ++fullTextRunId;
            fullTextSearching = false;
            fullTextProgress = '';
            fullTextHitsMap = new Map();
            renderWorldList();
        }
    }, 150);

    const debouncedEntrySearch = debounce(() => {
        renderEntriesList();
    }, 150);

    // ==========================================
    // Sidebar Filtering, Tags & Folders
    // ==========================================

    function getWorldTagOptions() {
        const options = new Map();
        for (const world of worldsList) {
            const counted = new Set();
            for (const tag of folderStore.getTags(world.file_id)) {
                const key = tag.toLowerCase();
                if (counted.has(key)) continue;
                counted.add(key);
                if (!options.has(key)) options.set(key, { key, tag, count: 0 });
                options.get(key).count++;
            }
        }
        for (const key of selectedWorldTags) {
            if (!options.has(key)) options.set(key, { key, tag: key, count: 0 });
        }
        return [...options.values()].sort((a, b) => compareNatural(a.tag, b.tag));
    }

    function worldMatchesTags(world) {
        const keys = new Set(folderStore.getTags(world.file_id).map(t => t.toLowerCase()));
        if (untaggedOnly) return keys.size === 0;
        if (!selectedWorldTags.size) return true;
        const selected = [...selectedWorldTags];
        return worldTagMatch === 'any'
            ? selected.some(k => keys.has(k))
            : selected.every(k => keys.has(k));
    }

    function hasWorldFilters() {
        return Boolean(worldSearch.trim()) || selectedWorldTags.size > 0 || untaggedOnly;
    }

    function matchedRelationsFor(fileId, qLower) {
        if (!qLower) return [];
        const hits = [];
        const charBoth = [...(primaryMap.get(fileId) || []), ...(auxMap.get(fileId) || [])];
        for (const c of charBoth) {
            if (c.name.toLowerCase().includes(qLower)) hits.push(c.name);
        }
        for (const chat of chatBoundMap.get(fileId) || []) {
            const cName = String(chat.file_name || '').replace(/\.jsonl$/i, '');
            if (`${chat.charName} ${cName}`.toLowerCase().includes(qLower)) {
                hits.push(`${chat.charName}: ${cName}`);
            }
        }
        for (const p of personaMap.get(fileId) || []) {
            if (p.toLowerCase().includes(qLower)) hits.push(`Persona: ${p}`);
        }
        return [...new Set(hits)];
    }

    function worldMatchesSidebarQuery(world, qRaw) {
        if (!qRaw) return true;
        if (fullTextMode) {
            const matcher = compileSearchMatcher(qRaw);
            const nameMatched = matcher ? matcher.test(world.file_id) : world.file_id.toLowerCase().includes(qRaw.toLowerCase());
            return nameMatched || fullTextHitsMap.has(world.file_id);
        }
        const qLower = qRaw.toLowerCase();
        if (world.file_id.toLowerCase().includes(qLower)) return true;
        if (folderStore.getTags(world.file_id).some(t => t.toLowerCase().includes(qLower))) return true;
        return matchedRelationsFor(world.file_id, qLower).length > 0;
    }

    function filteredSortedWorlds() {
        const q = worldSearch.trim();
        const list = worldsList.filter(w => worldMatchesTags(w) && worldMatchesSidebarQuery(w, q));
        const countOf = w => adapter.getCachedEntryCount(w.file_id) ?? -1;

        return [...list].sort((a, b) => {
            switch (worldSort) {
                case 'name-desc':
                    return compareNatural(b.file_id, a.file_id);
                case 'entries':
                    return (countOf(b) - countOf(a)) || compareNatural(a.file_id, b.file_id);
                case 'linked':
                    return (totalUsageCount(b.file_id) - totalUsageCount(a.file_id))
                        || compareNatural(a.file_id, b.file_id);
                case 'name':
                default:
                    return compareNatural(a.file_id, b.file_id);
            }
        });
    }

    function groupedWorlds(list = filteredSortedWorlds()) {
        const filtersActive = hasWorldFilters();
        const groups = [...folderStore.getFolders(), { id: '', name: '未分类' }].map(f => ({
            ...f,
            worlds: [],
            total: 0,
            expanded: filtersActive || !folderStore.isCollapsed(f.id),
        }));
        const byId = new Map(groups.map(g => [g.id, g]));
        for (const w of worldsList) {
            (byId.get(folderStore.folderFor(w.file_id)) || byId.get('')).total++;
        }
        for (const w of list) {
            (byId.get(folderStore.folderFor(w.file_id)) || byId.get('')).worlds.push(w);
        }
        return filtersActive ? groups.filter(g => g.worlds.length > 0) : groups;
    }

    function visibleSortedWorlds() {
        return groupedWorlds().filter(g => g.expanded).flatMap(g => g.worlds);
    }

    // ==========================================
    // Workbench DOM Creation
    // ==========================================

    function ensureWorkbenchDOM() {
        if (rootEl && rootEl.isConnected) return rootEl;

        const settings = adapter.getSettings();
        rootEl = document.createElement('div');
        rootEl.id = 'slm-workbench';
        rootEl.className = `slm-workbench slm-hidden${settings.sidebarCollapsed ? ' slm-sidebar-collapsed' : ''}`;
        rootEl.style.setProperty('--slm-sidebar-width', `${Math.min(520, Math.max(220, settings.sidebarWidth || 310))}px`);

        rootEl.innerHTML = `
            <aside class="slm-sidebar" id="slm-sidebar" aria-label="世界书列表侧栏">
                <div class="slm-sidebar-head">
                    <div class="slm-brand">
                        <i class="fa-solid fa-book-atlas"></i>
                        <span>世界书管理</span>
                    </div>
                    <div class="slm-sidebar-top-actions">
                        <button type="button" class="slm-btn slm-btn-primary slm-btn-sm" data-action="create-world" title="新建空白世界书">
                            <i class="fa-solid fa-plus"></i> <span>新建</span>
                        </button>
                        <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="import-world" title="导入世界书或角色卡内嵌书 JSON">
                            <i class="fa-solid fa-file-import"></i> <span>导入</span>
                        </button>
                        <button type="button" class="slm-icon-btn" id="slm-new-folder-btn" data-action="create-folder" title="新建文件夹" aria-label="新建文件夹">
                            <i class="fa-solid fa-folder-plus"></i>
                        </button>
                        <button type="button" class="slm-icon-btn slm-desktop-only" data-action="collapse-sidebar" title="收起侧边栏" aria-label="收起侧边栏">
                            <i class="fa-solid fa-angles-left"></i>
                        </button>
                        <button type="button" class="slm-icon-btn slm-mobile-only" data-action="close-workbench" title="关闭世界书工作台" aria-label="关闭">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                    <input type="file" id="slm-import-input" accept=".json,application/json" multiple class="slm-hidden">
                </div>

                <div class="slm-sidebar-tools">
                    <div class="slm-search-row">
                        <div class="slm-search-box">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <input type="search" id="slm-world-search" class="slm-search-input" placeholder="搜索书名、角色、聊天…" autocomplete="off">
                        </div>
                        <button type="button" class="slm-fulltext-btn" id="slm-fulltext-toggle" aria-pressed="false" title="开启后跨所有世界书检索条目标题、关键词与正文（支持 /正则/）">
                            全文
                        </button>
                    </div>

                    <div class="slm-filter-row">
                        <select id="slm-world-sort" class="slm-select slm-select-sm" aria-label="世界书排序">
                            <option value="name">名称 A → Z</option>
                            <option value="name-desc">名称 Z → A</option>
                            <option value="entries">条目数最多</option>
                            <option value="linked">关联数最多</option>
                        </select>
                        <button type="button" class="slm-tag-toggle-btn" id="slm-tag-filter-btn" aria-expanded="false">
                            <i class="fa-solid fa-tags"></i>
                            <span id="slm-tag-filter-summary">全部标签</span>
                            <i class="fa-solid fa-chevron-down"></i>
                        </button>
                        <button type="button" class="slm-world-batch-toggle" id="slm-world-batch-toggle" data-action="toggle-world-batch" aria-pressed="false" title="批量选择世界书并移动文件夹">
                            <i class="fa-solid fa-list-check"></i>
                            <span>批量</span>
                        </button>
                    </div>

                    <div id="slm-tag-filter-panel" class="slm-tag-filter-panel slm-hidden">
                        <input type="search" id="slm-tag-search" class="slm-input slm-input-sm" placeholder="筛选标签…" autocomplete="off">
                        <div class="slm-tag-mode-row">
                            <select id="slm-tag-match" class="slm-select slm-select-sm">
                                <option value="all">匹配全部已选 (AND)</option>
                                <option value="any">匹配任一已选 (OR)</option>
                            </select>
                            <label class="slm-check-inline"><input type="checkbox" id="slm-untagged-only"> 未打标</label>
                        </div>
                        <div id="slm-tag-options" class="slm-tag-options"></div>
                        <button type="button" class="slm-link-btn" id="slm-clear-tags">清空标签筛选</button>
                    </div>
                </div>

                <div class="slm-world-batch-bar slm-hidden" id="slm-world-batch-bar" role="region" aria-label="世界书批量操作"></div>

                <div class="slm-world-list" id="slm-world-list" role="region" aria-label="世界书列表"></div>
            </aside>

            <div class="slm-resizer slm-desktop-only" id="slm-sidebar-resizer" title="拖拽调整侧边栏宽度"></div>

            <main class="slm-editor-pane" id="slm-editor-pane" aria-label="世界书条目编辑区"></main>
        `;

        document.body.appendChild(rootEl);
        attachWorkbenchEvents();
        renderEmptyEditor();
        return rootEl;
    }

    // ==========================================
    // Rendering: Sidebar World List
    // ==========================================

    function renderTagFilterPanel() {
        if (!rootEl) return;
        const btn = rootEl.querySelector('#slm-tag-filter-btn');
        const summary = rootEl.querySelector('#slm-tag-filter-summary');
        const panel = rootEl.querySelector('#slm-tag-filter-panel');
        const untaggedEl = rootEl.querySelector('#slm-untagged-only');
        const matchEl = rootEl.querySelector('#slm-tag-match');
        const optionsEl = rootEl.querySelector('#slm-tag-options');
        if (!btn || !panel || !optionsEl) return;

        const ready = folderStore.isReady();
        btn.disabled = !ready;
        btn.setAttribute('aria-expanded', String(tagFilterOpen));
        btn.classList.toggle('slm-active', selectedWorldTags.size > 0 || untaggedOnly);
        summary.textContent = untaggedOnly
            ? '仅无标签'
            : selectedWorldTags.size > 0
                ? `已选 ${selectedWorldTags.size}`
                : '全部标签';
        panel.classList.toggle('slm-hidden', !tagFilterOpen);
        untaggedEl.checked = untaggedOnly;
        matchEl.value = worldTagMatch;

        const q = tagFilterSearch.trim().toLowerCase();
        const tags = getWorldTagOptions().filter(t => !q || t.tag.toLowerCase().includes(q));
        optionsEl.innerHTML = tags.length
            ? tags.map(t => `
                <label class="slm-tag-opt">
                    <input type="checkbox" data-tag-key="${esc(t.key)}" ${selectedWorldTags.has(t.key) ? 'checked' : ''}>
                    <span class="slm-tag-opt-name">${esc(t.tag)}</span>
                    <span class="slm-folder-cnt">${t.count}</span>
                </label>`).join('')
            : `<div class="slm-muted slm-pad-xs">${q ? '无匹配标签' : '暂无标签，点击世界书右侧标签图标即可添加'}</div>`;
    }

    function renderWorldBadges(bindings) {
        const parts = [];
        if (bindings.global) {
            parts.push('<span class="slm-wbadge slm-wbadge-global" title="全局启用中 (Global Active)"><i class="fa-solid fa-globe"></i></span>');
        }
        if (bindings.primary > 0) {
            parts.push(`<span class="slm-wbadge slm-wbadge-primary" title="作为主世界书绑定于 ${bindings.primary} 个角色"><i class="fa-solid fa-link"></i>${bindings.primary}</span>`);
        }
        if (bindings.additional > 0) {
            parts.push(`<span class="slm-wbadge slm-wbadge-aux" title="作为附加世界书挂载于 ${bindings.additional} 个角色"><i class="fa-solid fa-book-medical"></i>${bindings.additional}</span>`);
        }
        if (bindings.chats === null) {
            parts.push(`<span class="slm-wbadge slm-wbadge-chats" title="${chatIndexFailed ? '单聊索引加载失败' : '正在统计单聊绑定…'}"><i class="fa-solid fa-comments"></i>${chatIndexFailed ? '?' : '…'}</span>`);
        } else if (bindings.chats > 0) {
            parts.push(`<span class="slm-wbadge slm-wbadge-chats" title="已绑定至 ${bindings.chats} 个单聊"><i class="fa-solid fa-comments"></i>${bindings.chats}</span>`);
        }
        if (bindings.persona > 0) {
            parts.push(`<span class="slm-wbadge slm-wbadge-persona" title="被 ${bindings.persona} 个 Persona 占用"><i class="fa-solid fa-id-badge"></i>${bindings.persona}</span>`);
        }
        if (bindings.group > 0) {
            parts.push(`<span class="slm-wbadge slm-wbadge-group" title="被 ${bindings.group} 个群聊占用"><i class="fa-solid fa-users"></i>${bindings.group}</span>`);
        }
        return parts.join('');
    }

    function renderWorldRow(world, qRaw) {
        const fileId = world.file_id;
        const active = fileId === currentWorld ? ' slm-active' : '';
        const count = (fileId === currentWorld && workingWorld?.entries)
            ? Object.keys(workingWorld.entries).length
            : adapter.getCachedEntryCount(fileId);
        const bindings = bindingCountsFor(fileId);
        const tags = folderStore.getTags(fileId);

        const qLower = qRaw.toLowerCase();
        const relHits = (!fullTextMode && qLower && !fileId.toLowerCase().includes(qLower))
            ? matchedRelationsFor(fileId, qLower)
            : [];

        const metaParts = [count === null ? '统计中…' : `${count} 条目`];
        if (bindings.global) metaParts.push('全局启用');

        const tagPills = tags.length
            ? `<span class="slm-world-tags">${tags.slice(0, 3).map(t => `<span class="slm-world-tag">${esc(t)}</span>`).join('')}${tags.length > 3 ? `<span class="slm-world-tag">+${tags.length - 3}</span>` : ''}</span>`
            : '';

        const relLine = relHits.length
            ? `<span class="slm-world-via" title="${esc(relHits.join(', '))}"><i class="fa-solid fa-magnifying-glass"></i> 关联命中：${esc(relHits.join(', '))}</span>`
            : '';

        const ftHits = fullTextMode && qRaw ? (fullTextHitsMap.get(fileId) || []) : [];
        const ftHtml = ftHits.length
            ? `<div class="slm-ft-hits">
                ${ftHits.slice(0, 6).map(h => `
                    <button type="button" class="slm-ft-hit-row" data-action="jump-hit" data-world="${esc(fileId)}" data-uid="${esc(h.uid)}" title="点击跳转并展开此条目">
                        <span class="slm-ft-field">${esc(h.field)}</span>
                        <span class="slm-ft-title">[#${esc(h.displayUid)}] ${esc(h.title)}</span>
                        ${h.snippet ? `<span class="slm-ft-snippet">${esc(h.snippet)}</span>` : ''}
                    </button>`).join('')}
                ${ftHits.length > 6 ? `<div class="slm-ft-more">还有 ${ftHits.length - 6} 条匹配，点选此书后可在右侧搜索查看</div>` : ''}
               </div>`
            : '';

        const isSelected = worldBatchMode && selectedWorlds.has(fileId);
        return `
            <div class="slm-world-item">
                <div class="slm-world-row-wrap${active}${isSelected ? ' slm-world-selected' : ''}">
                    ${worldBatchMode ? `<input type="checkbox" class="slm-world-check" data-action="toggle-world-select" data-world="${esc(fileId)}" ${isSelected ? 'checked' : ''} aria-label="选择世界书 ${esc(fileId)}">` : ''}
                    <button type="button" class="slm-world-row${active}" data-action="select-world" data-world="${esc(fileId)}" title="${esc(fileId)}">
                        <i class="fa-solid fa-book slm-world-icon"></i>
                        <span class="slm-world-info">
                            <span class="slm-world-name">${esc(fileId)}</span>
                            <span class="slm-world-meta">${esc(metaParts.join(' · '))}</span>
                            ${relLine}
                            ${tagPills}
                        </span>
                        <span class="slm-world-badges">${renderWorldBadges(bindings)}</span>
                    </button>
                    ${worldBatchMode ? '' : `
                    <span class="slm-world-ops">
                        <button type="button" class="slm-row-op" data-action="edit-tags" data-world="${esc(fileId)}" title="编辑标签" aria-label="编辑标签" ${folderStore.isReady() ? '' : 'disabled'}>
                            <i class="fa-solid fa-tags"></i>
                        </button>
                        <button type="button" class="slm-row-op" data-action="move-world" data-world="${esc(fileId)}" title="移入文件夹" aria-label="移入文件夹" ${folderStore.isReady() ? '' : 'disabled'}>
                            <i class="fa-solid fa-folder-open"></i>
                        </button>
                    </span>`}
                </div>
                ${ftHtml}
            </div>`;
    }

    function renderWorldBatchBar(filteredList = filteredSortedWorlds()) {
        if (!rootEl) return;
        const toggleBtn = rootEl.querySelector('#slm-world-batch-toggle');
        const bar = rootEl.querySelector('#slm-world-batch-bar');
        const ready = folderStore.isReady();

        if (!ready && worldBatchMode) {
            worldBatchMode = false;
            selectedWorlds.clear();
            lastClickedWorldId = null;
        }

        if (toggleBtn) {
            toggleBtn.disabled = !ready;
            toggleBtn.classList.toggle('slm-active', worldBatchMode);
            toggleBtn.setAttribute('aria-pressed', String(worldBatchMode));
        }
        if (!bar) return;

        // Prune stale names no longer in worldsList
        const validIds = new Set(worldsList.map(w => w.file_id));
        for (const id of [...selectedWorlds]) {
            if (!validIds.has(id)) selectedWorlds.delete(id);
        }

        if (!worldBatchMode) {
            bar.classList.add('slm-hidden');
            bar.innerHTML = '';
            return;
        }

        const filteredIds = filteredList.map(w => w.file_id);
        const selectedInFiltered = filteredIds.filter(id => selectedWorlds.has(id)).length;
        const allFilteredSelected = filteredIds.length > 0 && selectedInFiltered === filteredIds.length;
        const filterNote = filteredIds.length < worldsList.length
            ? ` <span class="slm-world-batch-sub">（当前匹配 ${selectedInFiltered}/${filteredIds.length}）</span>`
            : '';

        bar.classList.remove('slm-hidden');
        bar.innerHTML = `
            <div class="slm-world-batch-top">
                <span class="slm-world-batch-count">
                    <i class="fa-solid fa-check-double"></i>
                    已选 <strong>${selectedWorlds.size}</strong> 本${filterNote}
                </span>
                <button type="button" class="slm-row-op" data-action="toggle-world-batch" title="退出批量模式" aria-label="退出批量模式">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="slm-world-batch-actions">
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="select-all-worlds" ${filteredIds.length === 0 ? 'disabled' : ''}>
                    ${allFilteredSelected ? '取消全选' : '全选当前'}
                </button>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="clear-world-selection" ${selectedWorlds.size === 0 ? 'disabled' : ''}>
                    清空
                </button>
                <button type="button" class="slm-btn slm-btn-primary slm-btn-sm" data-action="batch-move-worlds" ${selectedWorlds.size === 0 || !ready ? 'disabled' : ''}>
                    <i class="fa-solid fa-folder-open"></i> 移入文件夹
                </button>
            </div>
        `;
    }

    function renderWorldList() {
        if (!rootEl) return;
        const listEl = rootEl.querySelector('#slm-world-list');
        const newFolderBtn = rootEl.querySelector('#slm-new-folder-btn');
        const ftBtn = rootEl.querySelector('#slm-fulltext-toggle');
        const searchEl = rootEl.querySelector('#slm-world-search');
        if (!listEl) return;

        if (newFolderBtn) newFolderBtn.disabled = !folderStore.isReady();
        if (ftBtn) {
            ftBtn.classList.toggle('slm-active', fullTextMode);
            ftBtn.setAttribute('aria-pressed', String(fullTextMode));
        }
        if (searchEl) {
            searchEl.placeholder = fullTextMode
                ? '全文检索所有世界书标题/关键词/正文（支持 /正则/）…'
                : '搜索书名、角色、单聊或标签…';
        }

        renderTagFilterPanel();

        const list = filteredSortedWorlds();
        renderWorldBatchBar(list);
        const qRaw = worldSearch.trim();
        let html = '';

        if (folderLoadError) {
            html += '<div class="slm-banner-warn">文件夹与标签配置加载失败，世界书本体仍可正常读写。</div>';
        }

        if (fullTextSearching && fullTextProgress) {
            html += `<div class="slm-ft-progress"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(fullTextProgress)}</div>`;
        }

        if (creatingNewWorld) {
            html += `
                <div class="slm-new-world-row" id="slm-new-world-row">
                    <i class="fa-solid fa-book"></i>
                    <input type="text" id="slm-new-world-input" class="slm-input slm-input-sm" placeholder="输入新世界书名称，回车创建…" autocomplete="off">
                </div>`;
        }

        if (!list.length && !creatingNewWorld && !fullTextSearching) {
            html += worldsList.length === 0
                ? '<div class="slm-empty-hint">当前还没有任何世界书，点击上方“新建”或“导入”开始。</div>'
                : '<div class="slm-empty-hint">没有匹配当前筛选条件的世界书。</div>';
        }

        const filtersActive = hasWorldFilters();
        const partialFolderIds = new Set();
        for (const group of groupedWorlds(list)) {
            const countLabel = filtersActive ? `${group.worlds.length} / ${group.total}` : `${group.total}`;
            let folderCheckHtml = '';
            if (worldBatchMode && group.worlds.length > 0) {
                const selInGroup = group.worlds.filter(w => selectedWorlds.has(w.file_id)).length;
                const allInGroup = selInGroup === group.worlds.length;
                if (selInGroup > 0 && !allInGroup) partialFolderIds.add(group.id);
                folderCheckHtml = `<input type="checkbox" class="slm-folder-check" data-action="toggle-folder-select" data-folder="${esc(group.id)}" ${allInGroup ? 'checked' : ''} aria-label="全选文件夹 ${esc(group.name)}" title="全选/取消全选“${esc(group.name)}”中当前显示的 ${group.worlds.length} 本世界书">`;
            }
            html += `
                <section class="slm-folder-group">
                    <div class="slm-folder-head">
                        ${folderCheckHtml}
                        <button type="button" class="slm-folder-toggle" data-action="toggle-folder" data-folder="${esc(group.id)}" aria-expanded="${group.expanded}" ${filtersActive || !folderStore.isReady() ? 'disabled' : ''} title="${filtersActive ? '清空筛选后可折叠文件夹' : esc(group.name)}">
                            <i class="fa-solid fa-chevron-${group.expanded ? 'down' : 'right'} slm-folder-chevron"></i>
                            <i class="fa-solid fa-folder${group.expanded ? '-open' : ''}"></i>
                            <span class="slm-folder-name">${esc(group.name)}</span>
                            <span class="slm-folder-cnt">${countLabel}</span>
                        </button>
                        ${group.id && !worldBatchMode ? `
                            <button type="button" class="slm-row-op" data-action="rename-folder" data-folder="${esc(group.id)}" title="重命名文件夹"><i class="fa-solid fa-pen"></i></button>
                            <button type="button" class="slm-row-op" data-action="delete-folder" data-folder="${esc(group.id)}" title="删除文件夹"><i class="fa-solid fa-trash"></i></button>
                        ` : ''}
                    </div>
                    ${group.expanded ? `<div class="slm-folder-body">${group.worlds.map(w => renderWorldRow(w, qRaw)).join('') || '<div class="slm-folder-empty">文件夹为空</div>'}</div>` : ''}
                </section>`;
        }

        listEl.innerHTML = html;

        if (partialFolderIds.size > 0) {
            for (const chk of listEl.querySelectorAll('.slm-folder-check')) {
                if (partialFolderIds.has(chk.dataset.folder)) {
                    chk.indeterminate = true;
                }
            }
        }

        if (creatingNewWorld) {
            const inp = listEl.querySelector('#slm-new-world-input');
            inp?.focus();
        }
    }

    // ==========================================
    // Rendering: Right Editor Pane
    // ==========================================

    function renderEmptyEditor() {
        if (!rootEl) return;
        rootEl.classList.remove('slm-mobile-editing');
        const pane = rootEl.querySelector('#slm-editor-pane');
        if (!pane) return;

        pane.innerHTML = `
            <div class="slm-empty-editor">
                <div class="slm-empty-top">
                    <button type="button" class="slm-icon-btn slm-expand-sidebar-btn" data-action="expand-sidebar" title="展开侧边栏">
                        <i class="fa-solid fa-angles-right"></i>
                    </button>
                    <div class="slm-spacer"></div>
                    <button type="button" class="slm-icon-btn" data-action="close-workbench" title="关闭世界书工作台" aria-label="关闭">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
                <div class="slm-empty-center">
                    <i class="fa-solid fa-book-atlas slm-empty-hero"></i>
                    <h3>选择或创建一本世界书</h3>
                    <p>支持全局启用、主/附加/单聊三维绑定、跨书全文正则检索与条目批量迁移</p>
                    <div class="slm-inline-row">
                        <button type="button" class="slm-btn slm-btn-primary" data-action="create-world"><i class="fa-solid fa-plus"></i> 新建世界书</button>
                        <button type="button" class="slm-btn slm-btn-secondary" data-action="import-world"><i class="fa-solid fa-file-import"></i> 导入 JSON</button>
                    </div>
                </div>
            </div>`;
    }

    function renderHeaderRow2Content() {
        if (!currentWorld || !workingWorld) return '';
        const entries = Object.values(workingWorld.entries || {});
        const total = entries.length;

        // Synchronous heuristic sum first; refined asynchronously via updateWorldTokenSummary()
        let constTok = 0;
        let activeTok = 0;
        for (const [k, e] of Object.entries(workingWorld.entries || {})) {
            if (!e || e.disable) continue;
            const tok = entryTokenMap.get(k) ?? estimateTokens(e.content);
            activeTok += tok;
            if (e.constant) constTok += tok;
        }

        const prim = primaryMap.get(currentWorld) || [];
        const aux = auxMap.get(currentWorld) || [];
        const primAvatars = new Set(prim.map(p => p.avatar));
        const charRows = [
            ...prim.map(p => ({ ...p, isAux: false })),
            ...aux.filter(a => !primAvatars.has(a.avatar)).map(a => ({ ...a, isAux: true })),
        ];

        const charChips = charRows.slice(0, 6).map(c => `
            <span class="slm-rel-chip ${c.isAux ? 'slm-chip-aux' : 'slm-chip-primary'}" title="${c.isAux ? `附加世界书角色：${esc(c.name)}` : `主世界书角色：${esc(c.name)}`}">
                ${c.thumbnail ? `<img src="${esc(c.thumbnail)}" alt="" loading="lazy">` : '<i class="fa-solid fa-user"></i>'}
                <span>${esc(c.name)}</span>
                ${c.isAux ? '<em class="slm-chip-tag">附加</em>' : '<em class="slm-chip-tag">主书</em>'}
                <button type="button" class="slm-chip-x" data-action="${c.isAux ? 'quick-unlink-aux' : 'quick-unlink-primary'}" data-avatar="${esc(c.avatar)}" title="解除此角色关联">&times;</button>
            </span>`).join('')
            + (charRows.length > 6 ? `<button type="button" class="slm-chip-more" data-action="bind-primary">+${charRows.length - 6} 更多角色</button>` : '');

        const boundChats = chatBoundMap.get(currentWorld) || [];
        const chatChips = !chatIndexLoaded
            ? (chatIndexFailed
                ? '<span class="slm-meta-pill slm-subtle">单聊索引不可用</span>'
                : '<span class="slm-meta-pill slm-subtle"><i class="fa-solid fa-spinner fa-spin"></i> 加载单聊关联…</span>')
            : boundChats.slice(0, 5).map(c => {
                const clean = String(c.file_name || '').replace(/\.jsonl$/i, '');
                return `
                    <span class="slm-rel-chip slm-chip-chat" title="已绑定单聊：${esc(c.charName)} / ${esc(clean)}">
                        <i class="fa-solid fa-comments"></i>
                        <span>${esc(c.charName)}: ${esc(clean)}</span>
                        <button type="button" class="slm-chip-x" data-action="quick-unbind-chat" data-avatar="${esc(c.avatar)}" data-char-name="${esc(c.charName)}" data-file="${esc(c.file_name)}" title="解除此单聊绑定">&times;</button>
                    </span>`;
            }).join('')
            + (boundChats.length > 5 ? `<button type="button" class="slm-chip-more" data-action="manage-chat-links">+${boundChats.length - 5} 更多单聊</button>` : '');

        const personas = personaMap.get(currentWorld) || [];
        const personaPill = personas.length
            ? `<span class="slm-occ-pill slm-occ-persona" title="此世界书正被 Persona 挂载：${esc(personas.join('、'))}"><i class="fa-solid fa-id-badge"></i> Persona 占用: ${esc(personas.slice(0, 2).join('、'))}${personas.length > 2 ? ` 等${personas.length}个` : ''}</span>`
            : '';

        const groups = groupMap.get(currentWorld) || [];
        const groupPill = groups.length
            ? `<span class="slm-occ-pill slm-occ-group" title="此世界书正被群聊使用：${esc(groups.join('、'))}"><i class="fa-solid fa-users"></i> 群聊占用: ${esc(groups.slice(0, 2).join('、'))}${groups.length > 2 ? ` 等${groups.length}个` : ''}</span>`
            : '';

        return `
            <span class="slm-meta-pill" id="slm-meta-count"><i class="fa-solid fa-list-ol"></i> ${total} 条目</span>
            <span class="slm-meta-pill slm-meta-tokens" id="slm-meta-tokens" title="常驻 (Constant) 条目与全部已启用条目的估算 Token 数">
                <i class="fa-solid fa-coins"></i> 常驻 ~${constTok} / 启用 ~${activeTok} Tokens
            </span>
            ${personaPill}
            ${groupPill}
            ${charChips}
            ${chatChips}
        `;
    }

    function paintEditorHeaderMeta() {
        if (!rootEl || !currentWorld || !workingWorld) return;
        const row2 = rootEl.querySelector('#slm-editor-row2');
        if (row2) row2.innerHTML = renderHeaderRow2Content();

        const globalBtn = rootEl.querySelector('[data-action="toggle-global"]');
        if (globalBtn) {
            const isGlobal = globalWorldsSet.has(currentWorld);
            globalBtn.classList.toggle('slm-global-active', isGlobal);
            globalBtn.setAttribute('aria-pressed', String(isGlobal));
            const label = globalBtn.querySelector('span');
            if (label) label.textContent = isGlobal ? '全局已启用' : '全局启用';
        }
    }

    async function refreshWorldTokenSummaryAsync() {
        if (!currentWorld || !workingWorld?.entries) return;
        const seq = ++tokenCalcSeq;
        const targetWorld = currentWorld;
        let constSum = 0;
        let activeSum = 0;

        for (const [k, e] of Object.entries(workingWorld.entries)) {
            if (seq !== tokenCalcSeq || currentWorld !== targetWorld) return;
            if (!e) continue;
            const tok = await adapter.countTokens(e.content || '');
            if (seq !== tokenCalcSeq || currentWorld !== targetWorld) return;
            entryTokenMap.set(k, tok);
            if (!e.disable) {
                activeSum += tok;
                if (e.constant) constSum += tok;
            }
            const badge = rootEl ? findByUid(rootEl, '.slm-entry-tok-badge', k) : null;
            if (badge) badge.textContent = `~${tok} Tokens`;
        }

        const pill = rootEl?.querySelector('#slm-meta-tokens');
        if (pill && seq === tokenCalcSeq && currentWorld === targetWorld) {
            pill.innerHTML = `<i class="fa-solid fa-coins"></i> 常驻 ~${constSum} / 启用 ~${activeSum} Tokens`;
        }
    }

    function sortedFilteredEntries() {
        if (!workingWorld?.entries) return [];
        const matcher = compileSearchMatcher(entrySearch);
        const pairs = Object.entries(workingWorld.entries)
            .filter(([, e]) => e && typeof e === 'object' && entryMatchesSearch(e, matcher));

        pairs.sort(([ka, a], [kb, b]) => {
            switch (entrySort) {
                case 'custom':
                    return compareEntriesCustom([ka, a], [kb, b]);
                case 'uid': {
                    const na = Number(ka), nb = Number(kb);
                    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
                    return ka.localeCompare(kb, 'zh-CN', { numeric: true });
                }
                case 'title':
                    return compareNatural(entryTitle(a), entryTitle(b));
                case 'position':
                    return ((Number(a.position) || 0) - (Number(b.position) || 0))
                        || ((Number(a.order) ?? 100) - (Number(b.order) ?? 100));
                case 'tokens': {
                    const ta = entryTokenMap.get(ka) ?? estimateTokens(a.content);
                    const tb = entryTokenMap.get(kb) ?? estimateTokens(b.content);
                    return tb - ta;
                }
                case 'order':
                default:
                    return ((Number(a.order) ?? 100) - (Number(b.order) ?? 100))
                        || ((Number(a.displayIndex) ?? 0) - (Number(b.displayIndex) ?? 0));
            }
        });

        return pairs;
    }

    function renderBatchBar() {
        if (!rootEl) return;
        const bar = rootEl.querySelector('#slm-batch-bar');
        const selAllEl = rootEl.querySelector('#slm-select-all-entries');
        if (!bar) return;

        const visibleKeys = sortedFilteredEntries().map(([k]) => k);
        if (selAllEl) {
            const selectedVisible = visibleKeys.filter(k => selectedEntryKeys.has(k)).length;
            selAllEl.checked = visibleKeys.length > 0 && selectedVisible === visibleKeys.length;
            selAllEl.indeterminate = selectedVisible > 0 && selectedVisible < visibleKeys.length;
        }

        const n = selectedEntryKeys.size;
        if (n === 0) {
            bar.classList.add('slm-hidden');
            bar.innerHTML = '';
            return;
        }

        bar.classList.remove('slm-hidden');
        bar.innerHTML = `
            <span class="slm-batch-count"><i class="fa-solid fa-check-double"></i> 已选 <strong>${n}</strong> 条</span>
            <div class="slm-batch-actions">
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="batch-copy"><i class="fa-solid fa-copy"></i> 复制到其他书…</button>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="batch-move"><i class="fa-solid fa-right-left"></i> 移动到其他书…</button>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="batch-enable"><i class="fa-solid fa-toggle-on"></i> 批量启用</button>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="batch-disable"><i class="fa-solid fa-toggle-off"></i> 批量禁用</button>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="batch-edit-params"><i class="fa-solid fa-sliders"></i> 批量修改位置/深度/顺序/分组…</button>
                <button type="button" class="slm-btn slm-btn-danger slm-btn-sm" data-action="batch-delete"><i class="fa-solid fa-trash"></i> 批量删除</button>
                <button type="button" class="slm-link-btn" data-action="batch-clear">取消选择</button>
            </div>
        `;
    }

    function renderPillItemHtml(keyStr, field, val, idx) {
        return `
            <span class="slm-pill">
                <span>${esc(val)}</span>
                <button type="button" class="slm-pill-x" data-action="remove-pill" data-uid="${esc(keyStr)}" data-field="${esc(field)}" data-index="${idx}" title="移除">&times;</button>
            </span>`;
    }

    function renderPillField(keyStr, field, values, placeholder, datalistId = '') {
        const arr = Array.isArray(values) ? values : [];
        const pills = arr.map((val, idx) => renderPillItemHtml(keyStr, field, val, idx)).join('');
        return `
            <div class="slm-pill-box" data-uid="${esc(keyStr)}" data-pill-box="${esc(field)}" data-placeholder="${esc(placeholder)}">
                ${pills}
                <input type="text" class="slm-pill-input" data-action="add-pill" data-uid="${esc(keyStr)}" data-field="${esc(field)}" placeholder="${arr.length ? '' : esc(placeholder)}" ${datalistId ? `list="${esc(datalistId)}"` : ''} autocomplete="off">
            </div>`;
    }

    function getEntryPillArray(entry, field) {
        if (field === 'cf.names') {
            entry.characterFilter = normalizeCharacterFilter(entry.characterFilter);
            return entry.characterFilter.names;
        }
        if (field === 'cf.tags') {
            entry.characterFilter = normalizeCharacterFilter(entry.characterFilter);
            return entry.characterFilter.tags;
        }
        if (!Array.isArray(entry[field])) entry[field] = [];
        return entry[field];
    }

    function createPillElement(keyStr, field, val, idx) {
        const temp = document.createElement('div');
        temp.innerHTML = renderPillItemHtml(keyStr, field, val, idx).trim();
        return temp.firstElementChild;
    }

    function findPillBox(card, field) {
        if (!card) return null;
        return card.querySelector(`.slm-pill-box[data-pill-box="${field}"]`);
    }

    function syncPillBoxDOM(card, keyStr, field, arr, { keepInputValue = false } = {}) {
        const box = findPillBox(card, field);
        if (!box) return false;
        const input = box.querySelector('.slm-pill-input');
        box.querySelectorAll('.slm-pill').forEach(el => el.remove());
        for (let i = 0; i < arr.length; i++) {
            const pillEl = createPillElement(keyStr, field, arr[i], i);
            if (!pillEl) continue;
            if (input && typeof box.insertBefore === 'function') {
                box.insertBefore(pillEl, input);
            } else {
                box.appendChild(pillEl);
            }
        }
        if (input) {
            if (!keepInputValue) input.value = '';
            const ph = arr.length ? '' : (box.dataset.placeholder || '');
            input.placeholder = ph;
            input.setAttribute?.('placeholder', ph);
        }
        return true;
    }

    function appendPillsToBoxDOM(card, keyStr, field, addedItems, startIdx, totalLen) {
        const box = findPillBox(card, field);
        if (!box) return false;
        const input = box.querySelector('.slm-pill-input');
        for (let i = 0; i < addedItems.length; i++) {
            const pillEl = createPillElement(keyStr, field, addedItems[i], startIdx + i);
            if (!pillEl) continue;
            if (input && typeof box.insertBefore === 'function') {
                box.insertBefore(pillEl, input);
            } else {
                box.appendChild(pillEl);
            }
        }
        if (input) {
            input.value = '';
            const ph = totalLen ? '' : (box.dataset.placeholder || '');
            input.placeholder = ph;
            input.setAttribute?.('placeholder', ph);
        }
        return true;
    }

    function renderEntryKeysPreviewHtml(e) {
        const state = entryState(e);
        if (state === 'constant') {
            return '<span class="slm-key-tag slm-key-const">常驻激活</span>';
        }
        const keysArr = Array.isArray(e?.key) ? e.key : [];
        return keysArr.slice(0, 3).map(k => `<span class="slm-key-tag">${esc(k)}</span>`).join('')
            + (keysArr.length > 3 ? `<span class="slm-key-tag">+${keysArr.length - 3}</span>` : '');
    }

    function syncEntryHeaderAfterPillChange(keyStr, field) {
        const wrap = rootEl?.querySelector('#slm-entries');
        const card = findByUid(wrap, '.slm-entry-card', keyStr);
        const entry = workingWorld?.entries?.[keyStr];
        if (!card || !entry) return;

        if (field === 'key') {
            const keysEl = card.querySelector('.slm-entry-keys');
            if (keysEl) keysEl.innerHTML = renderEntryKeysPreviewHtml(entry);
            const titleEl = card.querySelector('.slm-entry-title');
            if (titleEl) titleEl.textContent = entryTitle(entry);
        } else if (field === 'cf.names' || field === 'cf.tags') {
            const hasFilters = (Array.isArray(entry.triggers) && entry.triggers.length > 0)
                || (entry.characterFilter && ((entry.characterFilter.names?.length || 0) + (entry.characterFilter.tags?.length || 0) > 0));
            const existingFlag = card.querySelector('.slm-entry-filter-flag');
            if (hasFilters && !existingFlag) {
                const keysEl = card.querySelector('.slm-entry-keys');
                if (keysEl && typeof keysEl.after === 'function') {
                    const temp = document.createElement('div');
                    temp.innerHTML = '<span class="slm-entry-filter-flag" title="已配置触发时机或角色过滤规则"><i class="fa-solid fa-filter"></i></span>';
                    if (temp.firstElementChild) keysEl.after(temp.firstElementChild);
                }
            } else if (!hasFilters && existingFlag) {
                existingFlag.remove();
            }
        }
    }

    function commitPillInput(inputEl) {
        if (!inputEl || inputEl.dataset?.action !== 'add-pill') return false;
        const keyStr = inputEl.dataset.uid;
        const field = inputEl.dataset.field;
        const entry = workingWorld?.entries?.[keyStr];
        if (!entry || !field) return false;

        const tokens = splitKeywordTokens(inputEl.value);
        if (!tokens.length) {
            inputEl.value = '';
            return false;
        }

        const arr = getEntryPillArray(entry, field);
        const startIdx = arr.length;
        const added = [];
        for (const part of tokens) {
            if (!arr.includes(part)) {
                arr.push(part);
                added.push(part);
            }
        }

        inputEl.value = '';
        if (!added.length) return false;

        checkEntryDirty(keyStr);
        const card = findByUid(rootEl?.querySelector('#slm-entries'), '.slm-entry-card', keyStr);
        if (!appendPillsToBoxDOM(card, keyStr, field, added, startIdx, arr.length)) {
            refreshSingleEntryCard(keyStr);
        } else {
            syncEntryHeaderAfterPillChange(keyStr, field);
        }
        return true;
    }

    function flushPendingPillInputs() {
        if (!rootEl) return;
        const inputs = rootEl.querySelectorAll('.slm-pill-input[data-action="add-pill"]');
        for (const inp of inputs) {
            if (String(inp.value ?? '').trim()) {
                commitPillInput(inp);
            }
        }
    }

    function renderEntryBodyHtml(keyStr, e) {
        const advOpen = advancedUids.has(keyStr);
        const state = entryState(e);
        const atDepth = Number(e.position) === 4;
        const isOutlet = Number(e.position) === 7;
        const tok = entryTokenMap.get(keyStr) ?? estimateTokens(e.content);
        const hasRefPanel = typeof globalThis.STReferencePanel?.open === 'function';
        const cf = normalizeCharacterFilter(e.characterFilter);
        const activeTriggers = new Set(Array.isArray(e.triggers) ? e.triggers : []);

        const selectHtml = (field, curVal, opts, dataType = 'int') => `
            <select class="slm-select" data-field="${field}" data-uid="${esc(keyStr)}" data-type="${dataType}">
                ${opts.map(([v, label]) => `<option value="${esc(v)}"${String(v) === String(curVal ?? '') ? ' selected' : ''}>${esc(label)}</option>`).join('')}
            </select>`;

        const numHtml = (field, curVal, { placeholder = '', min = '', max = '' } = {}) => {
            const type = NULLABLE_NUMBERS.has(field) ? 'number-null' : 'number';
            const displayVal = (curVal === null || curVal === undefined) ? '' : curVal;
            return `<input type="number" class="slm-input" data-field="${field}" data-uid="${esc(keyStr)}" data-type="${type}" value="${esc(displayVal)}" placeholder="${esc(placeholder)}" ${min !== '' ? `min="${min}"` : ''} ${max !== '' ? `max="${max}"` : ''} autocomplete="off">`;
        };

        const checkHtml = (field, checked, label) => `
            <label class="slm-check-inline">
                <input type="checkbox" data-field="${field}" data-uid="${esc(keyStr)}" data-type="bool" ${checked ? 'checked' : ''}>
                <span>${esc(label)}</span>
            </label>`;

        return `
            <div class="slm-entry-body">
                <div class="slm-grid-2">
                    <div class="slm-field">
                        <label class="slm-field-label">条目标题 / 备注 (Memo)</label>
                        <input type="text" class="slm-input" data-field="comment" data-uid="${esc(keyStr)}" data-type="string" value="${esc(e.comment ?? '')}" placeholder="输入条目标题或注释说明…" autocomplete="off">
                    </div>
                    <div class="slm-field">
                        <label class="slm-field-label">触发模式 (Status)</label>
                        <div class="slm-seg-group" role="group">
                            <button type="button" class="slm-seg-btn ${state === 'normal' ? 'slm-active' : ''}" data-action="set-entry-state" data-uid="${esc(keyStr)}" data-state="normal">Normal 关键词</button>
                            <button type="button" class="slm-seg-btn ${state === 'constant' ? 'slm-active' : ''}" data-action="set-entry-state" data-uid="${esc(keyStr)}" data-state="constant">Constant 常驻</button>
                            <button type="button" class="slm-seg-btn ${state === 'vectorized' ? 'slm-active' : ''}" data-action="set-entry-state" data-uid="${esc(keyStr)}" data-state="vectorized">Vectorized 向量</button>
                        </div>
                    </div>
                </div>

                <div class="slm-field">
                    <div class="slm-content-label-row">
                        <label class="slm-field-label">内容 (Content)</label>
                        <div class="slm-content-tools">
                            <span class="slm-entry-tok-badge" data-uid="${esc(keyStr)}">~${tok} Tokens</span>
                            ${hasRefPanel ? `
                                <button type="button" class="slm-btn slm-btn-secondary slm-btn-xs" data-action="insert-reference" data-uid="${esc(keyStr)}" title="唤起引用面板并在当前光标处插入模板表达式">
                                    <i class="fa-solid fa-paperclip"></i> 插入引用
                                </button>` : ''}
                        </div>
                    </div>
                    <textarea class="slm-textarea" data-field="content" data-uid="${esc(keyStr)}" data-type="string" rows="5" placeholder="当此世界书条目激活时注入到提示词中的正文内容（支持宏与 EJS 模板）…">${esc(e.content ?? '')}</textarea>
                </div>

                ${state !== 'constant' ? `
                <div class="slm-keys-grid">
                    <div class="slm-field">
                        <label class="slm-field-label">${state === 'vectorized' ? '向量检索源关键词' : '主关键词 (Primary Keys，支持逗号批量粘贴与 /正则/)'}</label>
                        ${renderPillField(keyStr, 'key', e.key, '输入关键词后按 Enter 或逗号添加…')}
                    </div>
                    <div class="slm-field">
                        <label class="slm-field-label">次要逻辑 (Logic)</label>
                        ${selectHtml('selectiveLogic', e.selectiveLogic ?? 0, LOGIC_OPTIONS)}
                    </div>
                    <div class="slm-field">
                        <label class="slm-field-label">可选过滤词 (Secondary Keys)</label>
                        ${renderPillField(keyStr, 'keysecondary', e.keysecondary, '留空则忽略次要过滤…')}
                    </div>
                </div>` : ''}

                <div class="slm-grid-3">
                    <div class="slm-field">
                        <label class="slm-field-label">插入位置 (Position)</label>
                        ${selectHtml('position', e.position ?? 0, POSITION_OPTIONS)}
                    </div>
                    ${atDepth ? `
                        <div class="slm-field">
                            <label class="slm-field-label">插入深度 (Depth)</label>
                            ${numHtml('depth', e.depth ?? 4, { placeholder: '4', min: 0 })}
                        </div>
                        <div class="slm-field">
                            <label class="slm-field-label">注入角色 (Role)</label>
                            ${selectHtml('role', e.role ?? 0, ROLE_OPTIONS)}
                        </div>
                    ` : isOutlet ? `
                        <div class="slm-field slm-span-2">
                            <label class="slm-field-label">Outlet 插槽宏名称</label>
                            <input type="text" class="slm-input" data-field="outletName" data-uid="${esc(keyStr)}" data-type="string" value="${esc(e.outletName ?? '')}" placeholder="输入对应 {{outlet::名称}} 中的名称" autocomplete="off">
                        </div>
                    ` : `
                        <div class="slm-field">
                            <label class="slm-field-label">插入顺序 (Order，越小越靠前)</label>
                            ${numHtml('order', e.order ?? 100, { placeholder: '100' })}
                        </div>
                        <div class="slm-field">
                            <label class="slm-field-label">触发概率 (%)</label>
                            <div class="slm-inline-row">
                                ${numHtml('probability', e.probability ?? 100, { placeholder: '100', min: 0, max: 100 })}
                                ${checkHtml('useProbability', e.useProbability !== false, '启用')}
                            </div>
                        </div>
                    `}
                </div>

                ${(atDepth || isOutlet) ? `
                <div class="slm-grid-2">
                    <div class="slm-field">
                        <label class="slm-field-label">插入顺序 (Order，越小越靠前)</label>
                        ${numHtml('order', e.order ?? 100, { placeholder: '100' })}
                    </div>
                    <div class="slm-field">
                        <label class="slm-field-label">触发概率 (%)</label>
                        <div class="slm-inline-row">
                            ${numHtml('probability', e.probability ?? 100, { placeholder: '100', min: 0, max: 100 })}
                            ${checkHtml('useProbability', e.useProbability !== false, '启用')}
                        </div>
                    </div>
                </div>` : ''}

                <div class="slm-adv-wrap">
                    <button type="button" class="slm-adv-toggle" data-action="toggle-advanced" data-uid="${esc(keyStr)}">
                        <i class="fa-solid fa-chevron-${advOpen ? 'down' : 'right'}"></i>
                        <span>高级设置（递归 / 触发时机 Triggers / 角色与标签过滤 / 互斥组 / 时效）</span>
                    </button>
                    ${advOpen ? `
                    <div class="slm-adv-body">
                        <div class="slm-adv-section">
                            <div class="slm-adv-title">递归控制 (Recursion)</div>
                            <div class="slm-inline-checks">
                                ${checkHtml('excludeRecursion', Boolean(e.excludeRecursion), '不可被其他条目递归触发')}
                                ${checkHtml('preventRecursion', Boolean(e.preventRecursion), '阻止本条目继续触发后续递归')}
                            </div>
                            <div class="slm-grid-3">
                                <div class="slm-field">
                                    <label class="slm-field-label">延迟至第 N 层递归 (0 = 不延迟)</label>
                                    ${numHtml('delayUntilRecursion', e.delayUntilRecursion ?? 0, { placeholder: '0', min: 0 })}
                                </div>
                            </div>
                        </div>

                        <div class="slm-adv-section">
                            <div class="slm-adv-title">触发时机限定 (Triggers) <span class="slm-muted">（全不选表示所有生成场景均可触发）</span></div>
                            <div class="slm-trigger-pills">
                                ${TRIGGER_OPTIONS.map(([val, label]) => `
                                    <label class="slm-trigger-chip ${activeTriggers.has(val) ? 'slm-active' : ''}">
                                        <input type="checkbox" data-action="toggle-trigger" data-uid="${esc(keyStr)}" data-trigger="${esc(val)}" ${activeTriggers.has(val) ? 'checked' : ''}>
                                        <span>${esc(label)}</span>
                                    </label>`).join('')}
                            </div>
                        </div>

                        <div class="slm-adv-section">
                            <div class="slm-adv-title">角色与标签过滤 (Character Filter)</div>
                            <div class="slm-grid-3">
                                <div class="slm-field">
                                    <label class="slm-field-label">过滤模式</label>
                                    <select class="slm-select" data-action="charfilter-mode" data-uid="${esc(keyStr)}">
                                        <option value="include"${!cf.isExclude ? ' selected' : ''}>白名单：仅匹配以下角色/标签时可触发</option>
                                        <option value="exclude"${cf.isExclude ? ' selected' : ''}>黑名单：排除以下角色/标签</option>
                                    </select>
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">角色名称列表 (Names)</label>
                                    ${renderPillField(keyStr, 'cf.names', cf.names, '输入角色名回车添加…', 'slm-datalist-chars')}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">角色标签列表 (Tags)</label>
                                    ${renderPillField(keyStr, 'cf.tags', cf.tags, '输入角色标签回车添加…', 'slm-datalist-tags')}
                                </div>
                            </div>
                        </div>

                        <div class="slm-adv-section">
                            <div class="slm-adv-title">互斥组 (Inclusion Group)</div>
                            <div class="slm-grid-3">
                                <div class="slm-field">
                                    <label class="slm-field-label">分组名称（支持逗号分隔多组）</label>
                                    <input type="text" class="slm-input" data-field="group" data-uid="${esc(keyStr)}" data-type="string" value="${esc(e.group ?? '')}" placeholder="例如: weather, outfit" autocomplete="off">
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">组权重 (Weight)</label>
                                    ${numHtml('groupWeight', e.groupWeight ?? 100, { placeholder: '100', min: 0 })}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">使用组评分 (Group Scoring)</label>
                                    ${selectHtml('useGroupScoring', tristateValue(e.useGroupScoring), TRISTATE_OPTIONS, 'tristate')}
                                </div>
                            </div>
                            <div class="slm-inline-checks">
                                ${checkHtml('groupOverride', Boolean(e.groupOverride), '组内优先级强制覆盖 (Prioritize)')}
                            </div>
                        </div>

                        <div class="slm-adv-section">
                            <div class="slm-adv-title">扫描覆盖与时效 (Scan Overrides & Timed Effects)</div>
                            <div class="slm-grid-3">
                                <div class="slm-field">
                                    <label class="slm-field-label">扫描深度覆盖 (留空跟随全局)</label>
                                    ${numHtml('scanDepth', e.scanDepth, { placeholder: '全局默认', min: 0 })}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">区分大小写</label>
                                    ${selectHtml('caseSensitive', tristateValue(e.caseSensitive), TRISTATE_OPTIONS, 'tristate')}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">全词匹配 (Whole Words)</label>
                                    ${selectHtml('matchWholeWords', tristateValue(e.matchWholeWords), TRISTATE_OPTIONS, 'tristate')}
                                </div>
                            </div>
                            <div class="slm-grid-3">
                                <div class="slm-field">
                                    <label class="slm-field-label">持续回合 (Sticky)</label>
                                    ${numHtml('sticky', e.sticky, { placeholder: '关闭', min: 0 })}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">冷却回合 (Cooldown)</label>
                                    ${numHtml('cooldown', e.cooldown, { placeholder: '关闭', min: 0 })}
                                </div>
                                <div class="slm-field">
                                    <label class="slm-field-label">延迟回合 (Delay)</label>
                                    ${numHtml('delay', e.delay, { placeholder: '关闭', min: 0 })}
                                </div>
                            </div>
                        </div>

                        <div class="slm-adv-section">
                            <div class="slm-adv-title">额外匹配源与预算 (Additional Match Sources & Misc)</div>
                            <div class="slm-inline-checks">
                                ${MATCH_SOURCES.map(([f, label]) => checkHtml(f, Boolean(e[f]), label)).join('')}
                            </div>
                            <div class="slm-grid-2">
                                <div class="slm-field">
                                    <label class="slm-field-label">自动化触发 ID (Automation ID)</label>
                                    <input type="text" class="slm-input" data-field="automationId" data-uid="${esc(keyStr)}" data-type="string" value="${esc(e.automationId ?? '')}" placeholder="可选 QuickReply 自动化标识" autocomplete="off">
                                </div>
                                <div class="slm-field slm-align-end">
                                    ${checkHtml('ignoreBudget', Boolean(e.ignoreBudget), '无视世界书 Token 预算上限 (Ignore Budget)')}
                                </div>
                            </div>
                        </div>
                    </div>` : ''}
                </div>
            </div>`;
    }

    function renderEntryHeaderInnerHtml(keyStr, e) {
        const state = entryState(e);
        const disabled = Boolean(e.disable);
        const checked = selectedEntryKeys.has(keyStr);
        const expanded = expandedUids.has(keyStr);
        const posNum = Number(e.position) || 0;
        const posLabel = posNum === 4
            ? `@D${e.depth ?? 4}`
            : posNum === 7
                ? `Outlet${e.outletName ? `:${e.outletName}` : ''}`
                : (POSITION_SHORT[posNum] || '角色前');
        const tok = entryTokenMap.get(keyStr) ?? estimateTokens(e.content);
        const keysPreview = renderEntryKeysPreviewHtml(e);

        const hasFilters = (Array.isArray(e.triggers) && e.triggers.length > 0)
            || (e.characterFilter && ((e.characterFilter.names?.length || 0) + (e.characterFilter.tags?.length || 0) > 0));
        const isCustomSort = entrySort === 'custom';

        return `
            ${isCustomSort ? `<span class="slm-drag-handle" data-drag-handle="${esc(keyStr)}" title="按住上下拖拽调整顺序（勾选多条可成组移动）" aria-label="拖拽排序手柄"><i class="fa-solid fa-grip-vertical"></i></span>` : ''}
            <label class="slm-entry-sel" title="勾选条目（支持 Shift 连选）">
                <input type="checkbox" data-action="select-entry" data-uid="${esc(keyStr)}" ${checked ? 'checked' : ''}>
            </label>
            <button type="button" class="slm-switch ${disabled ? '' : 'slm-on'}" data-action="toggle-entry-enable" data-uid="${esc(keyStr)}" role="switch" aria-checked="${!disabled}" title="${disabled ? '已禁用，点击启用' : '已启用，点击禁用'}">
                <span class="slm-switch-knob"></span>
            </button>
            <button type="button" class="slm-entry-summary" data-action="toggle-entry" data-uid="${esc(keyStr)}" aria-expanded="${expanded}">
                <span class="slm-state-dot slm-dot-${state}" title="${state === 'constant' ? 'Constant 常驻' : state === 'vectorized' ? 'Vectorized 向量' : 'Normal 关键词'}"></span>
                <span class="slm-entry-uid">#${esc(e.uid ?? keyStr)}</span>
                <span class="slm-entry-title">${esc(entryTitle(e))}</span>
                <span class="slm-entry-keys">${keysPreview}</span>
                ${hasFilters ? '<span class="slm-entry-filter-flag" title="已配置触发时机或角色过滤规则"><i class="fa-solid fa-filter"></i></span>' : ''}
                <span class="slm-entry-pos">${esc(posLabel)}</span>
                <span class="slm-entry-ord" title="插入顺序 Order">Ord ${esc(e.order ?? 100)}</span>
                <span class="slm-entry-tok">~${tok}t</span>
                <i class="fa-solid fa-chevron-${expanded ? 'up' : 'down'} slm-entry-chev"></i>
            </button>
            <div class="slm-entry-ops">
                ${isCustomSort ? `
                <button type="button" class="slm-row-op slm-move-op" data-action="move-entry-up" data-uid="${esc(keyStr)}" title="上移一位（按住 Shift 点击移至顶部）"><i class="fa-solid fa-arrow-up"></i></button>
                <button type="button" class="slm-row-op slm-move-op" data-action="move-entry-down" data-uid="${esc(keyStr)}" title="下移一位（按住 Shift 点击移至底部）"><i class="fa-solid fa-arrow-down"></i></button>` : ''}
                <button type="button" class="slm-row-op" data-action="duplicate-entry" data-uid="${esc(keyStr)}" title="复制此条目"><i class="fa-solid fa-clone"></i></button>
                <button type="button" class="slm-row-op slm-danger-hover" data-action="delete-entry" data-uid="${esc(keyStr)}" title="删除此条目"><i class="fa-solid fa-trash"></i></button>
            </div>`;
    }

    function renderEntryCardHtml(keyStr, e) {
        const disabled = Boolean(e.disable);
        const expanded = expandedUids.has(keyStr);
        const selected = selectedEntryKeys.has(keyStr);
        return `
            <article class="slm-entry-card${expanded ? ' slm-expanded' : ''}${disabled ? ' slm-disabled' : ''}${selected ? ' slm-card-selected' : ''}" data-uid="${esc(keyStr)}">
                <div class="slm-entry-head">
                    ${renderEntryHeaderInnerHtml(keyStr, e)}
                </div>
                ${expanded ? renderEntryBodyHtml(keyStr, e) : ''}
            </article>`;
    }

    function autoGrowTextarea(ta) {
        if (!ta) return;
        ta.style.height = 'auto';
        const next = Math.min(560, Math.max(110, ta.scrollHeight + 2));
        ta.style.height = `${next}px`;
    }

    function refreshSingleEntryCard(keyStr, { headerOnly = false } = {}) {
        if (!rootEl || !workingWorld?.entries) return;
        const wrap = rootEl.querySelector('#slm-entries');
        const card = findByUid(wrap, '.slm-entry-card', keyStr);
        const entry = workingWorld.entries[keyStr];
        if (!card || !entry) return;

        card.classList.toggle('slm-expanded', expandedUids.has(keyStr));
        card.classList.toggle('slm-disabled', Boolean(entry.disable));
        card.classList.toggle('slm-card-selected', selectedEntryKeys.has(keyStr));

        const head = card.querySelector('.slm-entry-head');
        if (head) head.innerHTML = renderEntryHeaderInnerHtml(keyStr, entry);

        if (!headerOnly) {
            const oldBody = card.querySelector('.slm-entry-body');
            if (expandedUids.has(keyStr)) {
                const temp = document.createElement('div');
                temp.innerHTML = renderEntryBodyHtml(keyStr, entry).trim();
                const freshBody = temp.firstElementChild;
                if (freshBody) {
                    if (oldBody) oldBody.replaceWith(freshBody);
                    else card.appendChild(freshBody);
                    autoGrowTextarea(freshBody.querySelector('textarea[data-field="content"]'));
                }
            } else if (oldBody) {
                oldBody.remove();
            }
        }
    }

    function renderEntriesList() {
        if (!rootEl || !workingWorld) return;
        const wrap = rootEl.querySelector('#slm-entries');
        if (!wrap) return;

        const entries = sortedFilteredEntries();
        const total = Object.keys(workingWorld.entries || {}).length;

        if (!entries.length) {
            wrap.innerHTML = total === 0
                ? '<div class="slm-empty-hint">这本世界书还没有条目，点击右上角“＋ 新建条目”创建第一条设定。</div>'
                : '<div class="slm-empty-hint">没有匹配当前搜索词的条目。</div>';
        } else {
            wrap.innerHTML = entries.map(([k, e]) => renderEntryCardHtml(k, e)).join('');
            // Avoid synchronous layout thrashing on huge books (>80 expanded): only auto-grow reasonable counts immediately
            const textareas = wrap.querySelectorAll('.slm-entry-card.slm-expanded textarea[data-field="content"]');
            if (textareas.length <= 60) {
                textareas.forEach(autoGrowTextarea);
            }
        }

        const expandAllBtn = rootEl.querySelector('[data-action="toggle-expand-all"]');
        if (expandAllBtn) {
            const allExpanded = entries.length > 0 && entries.every(([k]) => expandedUids.has(k));
            expandAllBtn.innerHTML = allExpanded
                ? '<i class="fa-solid fa-compress"></i> <span>收起全部</span>'
                : '<i class="fa-solid fa-expand"></i> <span>展开全部</span>';
        }

        renderBatchBar();
    }

    function renderDatalistsHtml() {
        const charNames = adapter.getCharacters().map(c => c.name);
        const tagNames = adapter.getAllCharacterTags();
        return `
            <datalist id="slm-datalist-chars">
                ${charNames.map(n => `<option value="${esc(n)}"></option>`).join('')}
            </datalist>
            <datalist id="slm-datalist-tags">
                ${tagNames.map(t => `<option value="${esc(t)}"></option>`).join('')}
            </datalist>`;
    }

    function updateSaveButtonUI() {
        if (!rootEl) return;
        const btn = rootEl.querySelector('#slm-save-btn');
        if (!btn) return;
        btn.disabled = !dirty;
        btn.classList.toggle('slm-dirty', dirty);
        const span = btn.querySelector('span');
        if (span) span.textContent = dirty ? '保存 *' : '已保存';
    }

    function renderEditor() {
        if (!rootEl) return;
        if (!currentWorld || !workingWorld) {
            renderEmptyEditor();
            return;
        }

        rootEl.classList.add('slm-mobile-editing');
        const pane = rootEl.querySelector('#slm-editor-pane');
        if (!pane) return;

        const isGlobal = globalWorldsSet.has(currentWorld);

        pane.innerHTML = `
            <header class="slm-editor-head">
                <div class="slm-editor-row1">
                    <div class="slm-editor-title-wrap">
                        <button type="button" class="slm-icon-btn slm-mobile-only" data-action="mobile-back" title="返回世界书列表">
                            <i class="fa-solid fa-arrow-left"></i>
                        </button>
                        <button type="button" class="slm-icon-btn slm-expand-sidebar-btn" data-action="expand-sidebar" title="展开世界书列表侧栏">
                            <i class="fa-solid fa-angles-right"></i>
                        </button>
                        <h2 class="slm-world-title" id="slm-world-title" title="双击可快速重命名世界书">${esc(currentWorld)}</h2>
                    </div>

                    <div class="slm-bind-bar" role="toolbar" aria-label="世界书挂载与绑定">
                        <button type="button" class="slm-bind-btn ${isGlobal ? 'slm-global-active' : ''}" data-action="toggle-global" aria-pressed="${isGlobal}" title="在 SillyTavern 全局世界书中启用或停用本书">
                            <i class="fa-solid fa-globe"></i> <span>${isGlobal ? '全局已启用' : '全局启用'}</span>
                        </button>
                        <button type="button" class="slm-bind-btn" data-action="bind-primary" title="管理将本书作为主世界书的角色">
                            <i class="fa-solid fa-link"></i> <span>主书</span>
                        </button>
                        <button type="button" class="slm-bind-btn" data-action="bind-aux" title="管理将本书作为附加世界书 (Additional) 的角色">
                            <i class="fa-solid fa-plus"></i> <span>附加</span>
                        </button>
                        <button type="button" class="slm-bind-btn" data-action="bind-chats" title="管理绑定到本书的单聊会话">
                            <i class="fa-solid fa-comments"></i> <span>单聊</span>
                        </button>
                    </div>

                    <div class="slm-editor-right-ops">
                        <button type="button" class="slm-btn slm-btn-primary" id="slm-save-btn" data-action="save-world" ${dirty ? '' : 'disabled'} title="保存修改并同步刷新酒馆内存缓存 (Ctrl+S)">
                            <i class="fa-solid fa-floppy-disk"></i> <span>${dirty ? '保存 *' : '已保存'}</span>
                        </button>
                        <div class="slm-dropdown-wrap">
                            <button type="button" class="slm-icon-btn" data-action="toggle-more-menu" aria-label="更多操作" title="更多操作">
                                <i class="fa-solid fa-ellipsis-vertical"></i>
                            </button>
                            <div class="slm-dropdown-menu slm-hidden" id="slm-more-menu">
                                <button type="button" class="slm-dropdown-item" data-action="rename-world"><i class="fa-solid fa-pen"></i> 重命名世界书</button>
                                <button type="button" class="slm-dropdown-item" data-action="duplicate-world"><i class="fa-solid fa-clone"></i> 复制副本</button>
                                <button type="button" class="slm-dropdown-item" data-action="export-world"><i class="fa-solid fa-file-export"></i> 导出 JSON</button>
                                <hr class="slm-menu-sep">
                                <button type="button" class="slm-dropdown-item slm-danger-text" data-action="delete-world"><i class="fa-solid fa-trash"></i> 删除世界书</button>
                            </div>
                        </div>
                        <button type="button" class="slm-icon-btn" data-action="close-workbench" title="关闭世界书工作台" aria-label="关闭">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                </div>

                <div class="slm-editor-row2" id="slm-editor-row2">
                    ${renderHeaderRow2Content()}
                </div>
            </header>

            <div class="slm-entries-toolbar">
                <label class="slm-check-inline" title="全选 / 取消全选当前列表中的条目">
                    <input type="checkbox" id="slm-select-all-entries">
                    <span>全选</span>
                </label>
                <div class="slm-entry-search-box">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="search" id="slm-entry-search" class="slm-search-input" value="${esc(entrySearch)}" placeholder="搜索条目（标题 / 关键词 / 正文，支持 /正则/）…" autocomplete="off">
                </div>
                <select id="slm-entry-sort" class="slm-select slm-select-sm" aria-label="条目排序">
                    <option value="custom"${entrySort === 'custom' ? ' selected' : ''}>自定义顺序 (可拖拽)</option>
                    <option value="order"${entrySort === 'order' ? ' selected' : ''}>按插入顺序 (Order)</option>
                    <option value="uid"${entrySort === 'uid' ? ' selected' : ''}>按 UID 序号</option>
                    <option value="title"${entrySort === 'title' ? ' selected' : ''}>按标题 A → Z</option>
                    <option value="position"${entrySort === 'position' ? ' selected' : ''}>按插入位置</option>
                    <option value="tokens"${entrySort === 'tokens' ? ' selected' : ''}>按 Token 数降序</option>
                </select>
                <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" data-action="toggle-expand-all">
                    <i class="fa-solid fa-expand"></i> <span>展开全部</span>
                </button>
                <button type="button" class="slm-btn slm-btn-primary slm-btn-sm" data-action="add-entry">
                    <i class="fa-solid fa-plus"></i> <span>新建条目</span>
                </button>
            </div>

            <div class="slm-batch-bar slm-hidden" id="slm-batch-bar"></div>
            <div class="slm-entries-scroll" id="slm-entries-scroll">
                <div class="slm-entries-list" id="slm-entries"></div>
            </div>
            ${renderDatalistsHtml()}
        `;

        renderEntriesList();
        refreshWorldTokenSummaryAsync();
    }

    // ==========================================
    // Core Operations: Select, Save, Create, Rename, Duplicate, Delete, Import
    // ==========================================

    async function confirmUnsavedBeforeSwitch(actionDesc = '切换世界书') {
        if (!isDirty()) return true;
        const choice = await choiceDialog({
            title: '存在未保存的修改',
            message: `世界书“${currentWorld}”有尚未保存的修改，在${actionDesc}前如何处理？`,
            choices: [
                { id: 'discard', label: '放弃修改', danger: true },
                { id: 'save', label: '先保存修改', primary: true },
            ],
        });
        if (!choice) return false;
        if (choice === 'save') {
            return saveCurrentWorld();
        }
        return true;
    }

    async function confirmDiskDivergence(worldName) {
        const disk = await adapter.getWorldData(worldName);
        if (!disk) return true;
        const freshSnap = JSON.stringify(disk);
        if (freshSnap === diskSnapshot) return true;
        if (freshSnap === '{"entries":{}}') {
            const list = await adapter.listWorlds();
            if (!list.some(w => w.file_id.toLowerCase() === worldName.toLowerCase())) return true;
        }
        return confirmDialog({
            title: '磁盘文件已被外部修改',
            message: `“${worldName}”在你打开编辑后已在外部被修改（例如酒馆原生面板或其他页面）。继续保存将用当前编辑器的内容覆盖外部修改，确定覆盖吗？`,
            confirmLabel: '覆盖保存',
            danger: true,
        });
    }

    async function selectWorld(fileId, { focusUid = null, skipUnsavedCheck = false, preferLiveNativeEditor = false } = {}) {
        if (!fileId) return false;

        if (fileId === currentWorld && workingWorld) {
            rootEl?.classList.add('slm-mobile-editing');
            if (focusUid !== null && focusUid !== undefined) {
                focusEntryInEditor(uidKey(focusUid));
            }
            return true;
        }

        if (!skipUnsavedCheck && !(await confirmUnsavedBeforeSwitch('切换世界书'))) {
            return false;
        }

        cleanupEntryDrag();
        const useLiveNative = Boolean(preferLiveNativeEditor || (pendingLiveNativeWorld && pendingLiveNativeWorld === fileId));
        if (useLiveNative && pendingLiveNativeWorld === fileId) {
            pendingLiveNativeWorld = '';
        }

        const seq = ++selectSeq;
        const rawData = await adapter.getWorldData(fileId, { preferLiveNativeEditor: useLiveNative });
        if (seq !== selectSeq) return false; // Superseded by a newer selection

        if (!rawData) {
            showToast(`加载世界书“${fileId}”失败`, 'error');
            return false;
        }

        // Only expand a collapsed folder when NO search/tag filter is active (#9 A.2 fix!)
        if (!hasWorldFilters() && folderStore.isReady()) {
            const folderId = folderStore.folderFor(fileId);
            if (folderStore.isCollapsed(folderId)) {
                folderStore.expandFolder(folderId).catch(() => {});
            }
        }

        diskSnapshot = JSON.stringify(rawData);
        currentWorld = fileId;
        workingWorld = normalizeWorldData(rawData);
        fullTextWorldCache.set(fileId, deepClone(workingWorld));
        resetSnapshotsFromWorking();

        expandedUids.clear();
        advancedUids.clear();
        selectedEntryKeys.clear();
        entryTokenMap.clear();
        lastClickedEntryKey = null;
        entrySearch = '';

        if (focusUid !== null && focusUid !== undefined) {
            const targetKey = uidKey(focusUid);
            if (Object.hasOwn(workingWorld.entries, targetKey)) {
                expandedUids.add(targetKey);
            }
        }

        renderEditor();
        renderWorldList();

        if (focusUid !== null && focusUid !== undefined) {
            requestAnimationFrame(() => focusEntryInEditor(uidKey(focusUid)));
        }
        return true;
    }

    function focusEntryInEditor(keyStr) {
        if (!rootEl || !workingWorld?.entries?.[keyStr]) return;
        if (!expandedUids.has(keyStr)) {
            expandedUids.add(keyStr);
            refreshSingleEntryCard(keyStr);
        }
        const wrap = rootEl.querySelector('#slm-entries');
        const card = findByUid(wrap, '.slm-entry-card', keyStr);
        if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            card.classList.remove('slm-entry-flash');
            void card.offsetWidth;
            card.classList.add('slm-entry-flash');
        }
    }

    async function saveCurrentWorld() {
        flushPendingPillInputs();
        if (!currentWorld || !workingWorld || !dirty) return true;
        const btn = rootEl?.querySelector('#slm-save-btn');
        if (btn) btn.disabled = true;

        if (!(await confirmDiskDivergence(currentWorld))) {
            updateSaveButtonUI();
            return false;
        }

        const ok = await adapter.saveWorldData(currentWorld, workingWorld);
        if (!ok) {
            updateSaveButtonUI();
            showToast('保存世界书失败，请检查酒馆后端连接', 'error');
            return false;
        }

        const freshDisk = await adapter.getWorldData(currentWorld);
        diskSnapshot = freshDisk ? JSON.stringify(freshDisk) : JSON.stringify(workingWorld);
        fullTextWorldCache.set(currentWorld, deepClone(workingWorld));
        resetSnapshotsFromWorking();
        updateSaveButtonUI();
        renderWorldList();
        showToast(`世界书“${currentWorld}”已保存并实时同步至酒馆缓存`, 'success', 2800);
        return true;
    }

    function startInlineWorldCreate() {
        if (creatingNewWorld) {
            rootEl?.querySelector('#slm-new-world-input')?.focus();
            return;
        }
        creatingNewWorld = true;
        renderWorldList();
    }

    async function commitWorldCreate(rawName) {
        if (!creatingNewWorld) return;
        creatingNewWorld = false;

        const cleanName = sanitizeWorldName(rawName);
        if (!cleanName) {
            if (String(rawName || '').trim()) {
                showToast('世界书名称不包含有效文件名字符', 'warning');
            }
            // Surgical removal so focusout never destroys sibling world rows mid-click (#P1-4 fix!)
            rootEl?.querySelector('#slm-new-world-row')?.remove();
            return;
        }

        if (worldsList.some(w => w.file_id.toLowerCase() === cleanName.toLowerCase())) {
            showToast(`已存在名为“${cleanName}”的世界书`, 'warning');
            rootEl?.querySelector('#slm-new-world-row')?.remove();
            return;
        }

        rootEl?.querySelector('#slm-new-world-row')?.remove();
        const ok = await adapter.createWorld(cleanName, { entries: {} });
        if (!ok) {
            showToast('新建世界书失败', 'error');
            return;
        }

        await refreshWorldCatalog({ keepSelection: true });
        await selectWorld(cleanName);
        showToast(`已创建世界书“${cleanName}”`, 'success');
    }

    async function promptRenameCurrentWorld() {
        if (!currentWorld) return;
        const oldName = currentWorld;
        const inputName = await promptDialog({
            title: '重命名世界书',
            label: '新世界书名称',
            initialValue: oldName,
            maxLength: 160,
            confirmLabel: '重命名',
            validate(val) {
                const s = sanitizeWorldName(val);
                if (!s) return '请输入有效的世界书名称';
                if (s !== oldName && worldsList.some(w => w.file_id.toLowerCase() === s.toLowerCase())) {
                    return `已存在同名世界书“${s}”`;
                }
                return '';
            },
        });
        if (!inputName) return;
        const newName = sanitizeWorldName(inputName);
        if (!newName || newName === oldName) return;

        if (dirty && !(await confirmDiskDivergence(oldName))) return;

        const primaryBefore = [...(primaryMap.get(oldName) || [])];
        const boundChatsBefore = [...(chatBoundMap.get(oldName) || [])];

        const res = await adapter.renameWorld(oldName, newName, dirty ? workingWorld : null);
        if (!res.ok) {
            showToast(res.reason === 'exists' ? '目标名称已存在' : '重命名世界书失败', 'error');
            return;
        }

        currentWorld = newName;
        fullTextWorldCache.delete(oldName);
        if (workingWorld) {
            if (workingWorld.name !== undefined) workingWorld.name = newName;
            fullTextWorldCache.set(newName, deepClone(workingWorld));
            resetSnapshotsFromWorking();
        }

        try {
            await folderStore.renameWorld(oldName, newName);
        } catch {
            showToast('世界书已改名，但文件夹/标签映射保存失败', 'warning');
        }

        // Clean stale oldName from chatBoundMap unconditionally (#P1-5 fix!)
        chatBoundMap.delete(oldName);

        // Offer to re-point Primary Character links
        let relinkedChars = 0;
        if (primaryBefore.length > 0) {
            const doRelink = await confirmDialog({
                title: '同步更新角色主世界书？',
                message: `有 ${primaryBefore.length} 个角色将“${oldName}”设为主世界书，是否自动改绑为“${newName}”？`,
                confirmLabel: '同步改绑',
            });
            if (doRelink) {
                for (const ch of primaryBefore) {
                    if (await adapter.setCharacterPrimaryWorld(ch.avatar, newName)) relinkedChars++;
                }
            }
        }

        // Offer to migrate non-open Chat bindings
        let migratedChats = 0;
        let skippedOpenChats = 0;
        if (boundChatsBefore.length > 0) {
            const doRebindChats = await confirmDialog({
                title: '同步迁移单聊绑定？',
                message: `检测到 ${boundChatsBefore.length} 个单聊绑定了“${oldName}”，是否将非活跃单聊自动改绑至“${newName}”？`,
                confirmLabel: '迁移单聊绑定',
            });
            if (doRebindChats) {
                const nextBound = chatBoundMap.get(newName) || [];
                for (const c of boundChatsBefore) {
                    if (adapter.isChatOpenInST(c.avatar, c.file_name)) {
                        skippedOpenChats++;
                        continue;
                    }
                    const r = await adapter.setChatBoundWorld({ avatar: c.avatar, name: c.charName }, c.file_name, newName);
                    if (r.ok) {
                        migratedChats++;
                        nextBound.push({ ...c, world: newName });
                    }
                }
                if (nextBound.length) chatBoundMap.set(newName, nextBound);
            }
        }

        const freshDisk = await adapter.getWorldData(newName);
        diskSnapshot = freshDisk ? JSON.stringify(freshDisk) : JSON.stringify(workingWorld);

        await refreshWorldCatalog({ keepSelection: true });
        renderEditor();

        const notes = [];
        if (res.globalUpdated) notes.push('全局启用已同步');
        if (res.auxUpdated > 0) notes.push(`附加书已更新 ${res.auxUpdated} 处`);
        if (res.personaUpdated > 0) notes.push('Persona 绑定已同步');
        if (relinkedChars > 0) notes.push(`主书角色已更新 ${relinkedChars} 个`);
        if (migratedChats > 0) notes.push(`单聊已迁移 ${migratedChats} 个`);
        if (skippedOpenChats > 0) notes.push(`${skippedOpenChats} 个正在打开的单聊需手动重绑`);

        showToast(
            `已重命名为“${newName}”${notes.length ? `（${notes.join('，')}）` : ''}`,
            'success',
            4500,
        );
    }

    async function duplicateCurrentWorld() {
        if (!currentWorld || !workingWorld) return;
        let sourceData = null;

        if (dirty) {
            const mode = await choiceDialog({
                title: '复制世界书副本',
                message: `当前“${currentWorld}”包含未保存的修改，请选择副本来源：`,
                choices: [
                    { id: 'disk', label: '复制磁盘已保存版本' },
                    { id: 'working', label: '复制当前编辑内容（含未保存修改）', primary: true },
                ],
            });
            if (!mode) return;
            if (mode === 'working') {
                sourceData = deepClone(workingWorld);
            } else {
                sourceData = await adapter.getWorldData(currentWorld);
            }
        } else {
            sourceData = deepClone(workingWorld);
        }

        if (!sourceData) {
            showToast('读取源世界书失败', 'error');
            return;
        }

        let copyName = sanitizeWorldName(`${currentWorld} (副本)`);
        let n = 2;
        while (worldsList.some(w => w.file_id.toLowerCase() === copyName.toLowerCase())) {
            copyName = sanitizeWorldName(`${currentWorld} (副本 ${n++})`);
        }

        const ok = await adapter.importWorld(copyName, sourceData);
        if (!ok) {
            showToast('复制世界书副本失败', 'error');
            return;
        }

        await refreshWorldCatalog({ keepSelection: true });
        if (!dirty) {
            await selectWorld(copyName, { skipUnsavedCheck: true });
        }
        showToast(`已创建副本“${copyName}”`, 'success');
    }

    function exportCurrentWorld() {
        if (!currentWorld || !workingWorld) return;
        const json = JSON.stringify(workingWorld, null, 2);
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${currentWorld}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function deleteCurrentWorld() {
        if (!currentWorld) return;
        const target = currentWorld;
        const b = bindingCountsFor(target);
        const usageDesc = [];
        if (b.global) usageDesc.push('全局启用中');
        if (b.primary) usageDesc.push(`${b.primary} 个角色主世界书`);
        if (b.additional) usageDesc.push(`${b.additional} 个角色附加世界书`);
        if (b.chats) usageDesc.push(`${b.chats} 个单聊绑定`);
        if (b.persona) usageDesc.push(`${b.persona} 个 Persona 占用`);

        const ok = await confirmDialog({
            title: '永久删除世界书？',
            message: usageDesc.length
                ? `“${target}”当前正被使用（${usageDesc.join('、')}）。确定要永久删除吗？此操作不可撤销！`
                : `确定要永久删除世界书“${target}”吗？此操作不可撤销！`,
            confirmLabel: '永久删除',
            danger: true,
        });
        if (!ok) return;

        const primaryChars = [...(primaryMap.get(target) || [])];
        let clearPrimary = false;
        if (primaryChars.length > 0) {
            clearPrimary = await confirmDialog({
                title: '同时解除角色主世界书链接？',
                message: `是否同时清空那 ${primaryChars.length} 个角色卡片上的主世界书引用（避免残留指向已删除文件的死链）？`,
                confirmLabel: '一并解除',
                cancelLabel: '保留原引用',
            });
        }

        const res = await adapter.deleteWorld(target);
        if (!res.ok) {
            showToast('删除世界书失败', 'error');
            return;
        }

        try {
            await folderStore.removeWorld(target);
        } catch {
            // Non-fatal
        }

        if (clearPrimary) {
            for (const ch of primaryChars) {
                await adapter.setCharacterPrimaryWorld(ch.avatar, '');
            }
        }

        chatBoundMap.delete(target);
        fullTextWorldCache.delete(target);
        fullTextHitsMap.delete(target);

        currentWorld = null;
        workingWorld = null;
        dirty = false;
        dirtyEntryKeys.clear();

        await refreshWorldCatalog({ keepSelection: false });
        renderEmptyEditor();
        showToast(`已删除世界书“${target}”`, 'success');
    }

    async function importWorldFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;
        let importedCount = 0;
        let lastImportedName = '';

        for (const file of files) {
            try {
                const rawText = (await file.text()).replace(/^\uFEFF/, '');
                const json = JSON.parse(rawText);
                const parsed = extractImportedWorld(json, file.name);
                if (!parsed) {
                    showToast(`文件“${file.name}”不是可识别的世界书或含世界书的角色卡 JSON`, 'warning', 4500);
                    continue;
                }

                const baseId = parsed.preferredName;
                let finalName = baseId;
                let n = 2;
                while (worldsList.some(w => w.file_id.toLowerCase() === finalName.toLowerCase())) {
                    finalName = sanitizeWorldName(`${baseId} (${n++})`);
                }

                const ok = await adapter.importWorld(finalName, parsed.worldData);
                if (ok) {
                    importedCount++;
                    lastImportedName = finalName;
                    worldsList.push({ file_id: finalName, name: finalName, extensions: {} });
                    fullTextWorldCache.set(finalName, deepClone(parsed.worldData));
                }
            } catch (err) {
                console.error('[ST-Lorebook-Manager] import error:', err);
                showToast(`导入“${file.name}”失败：JSON 格式无效`, 'error');
            }
        }

        if (importedCount > 0) {
            await refreshWorldCatalog({ keepSelection: true });
            if (!dirty && lastImportedName) {
                await selectWorld(lastImportedName, { skipUnsavedCheck: true });
            }
            showToast(`成功导入 ${importedCount} 本世界书`, 'success');
        }
    }

    // ==========================================
    // Entry Mutations & Surgical DOM Updates
    // ==========================================

    function cleanupEntryDrag() {
        if (!activeEntryDrag) return;
        const st = activeEntryDrag;
        activeEntryDrag = null;
        if (st.rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(st.rafId);
        }
        if (st.pane && st.pointerId !== undefined) {
            try { st.pane.releasePointerCapture?.(st.pointerId); } catch { /* ignore */ }
        }
        st.pane?.removeEventListener('pointermove', st.onMove);
        st.pane?.removeEventListener('pointerup', st.onUp);
        st.pane?.removeEventListener('pointercancel', st.onCancel);
        const wrap = rootEl?.querySelector('#slm-entries');
        wrap?.classList.remove('slm-dragging-active');
        wrap?.querySelectorAll('.slm-card-dragging, .slm-drop-before, .slm-drop-after').forEach(el => {
            el.classList.remove('slm-card-dragging', 'slm-drop-before', 'slm-drop-after');
        });
    }

    function commitCustomOrder(nextVisibleKeys, { focusKey = null } = {}) {
        if (!workingWorld?.entries || entrySort !== 'custom') return false;
        const { changed } = reorderEntriesCustom(workingWorld.entries, nextVisibleKeys);
        if (!changed) return false;
        recomputeAllDirty();

        const wrap = rootEl?.querySelector('#slm-entries');
        if (wrap) {
            const orderedKeys = sortedFilteredEntries().map(([k]) => k);
            const cards = [...wrap.querySelectorAll('.slm-entry-card')];
            const cardByKey = new Map(cards.map(c => [c.dataset.uid, c]));
            if (cards.length === orderedKeys.length && orderedKeys.every(k => cardByKey.has(k))) {
                for (const k of orderedKeys) {
                    wrap.appendChild(cardByKey.get(k));
                }
            } else {
                renderEntriesList();
            }
            if (focusKey) {
                const targetCard = cardByKey.get(focusKey) || findByUid(wrap, '.slm-entry-card', focusKey);
                targetCard?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
            }
        }
        renderBatchBar();
        return true;
    }

    function stepMoveCustomEntry(keyStr, direction, toBoundary = false) {
        if (!workingWorld?.entries || entrySort !== 'custom') return false;
        const visibleKeys = sortedFilteredEntries().map(([k]) => k);
        if (visibleKeys.length < 2 || !visibleKeys.includes(keyStr)) return false;

        const movingSet = selectedEntryKeys.has(keyStr) && selectedEntryKeys.size > 1
            ? new Set(visibleKeys.filter(k => selectedEntryKeys.has(k)))
            : new Set([keyStr]);
        if (!movingSet.size || movingSet.size === visibleKeys.length) return false;

        const movingKeys = visibleKeys.filter(k => movingSet.has(k));
        const restKeys = visibleKeys.filter(k => !movingSet.has(k));

        let insertAt;
        if (direction < 0) {
            if (toBoundary) {
                insertAt = 0;
            } else {
                const firstMovingIdx = visibleKeys.indexOf(movingKeys[0]);
                let nonMovingBefore = 0;
                for (let i = 0; i < firstMovingIdx; i++) {
                    if (!movingSet.has(visibleKeys[i])) nonMovingBefore++;
                }
                insertAt = Math.max(0, nonMovingBefore - 1);
            }
        } else {
            if (toBoundary) {
                insertAt = restKeys.length;
            } else {
                const lastMovingIdx = visibleKeys.indexOf(movingKeys[movingKeys.length - 1]);
                let nonMovingBefore = 0;
                for (let i = 0; i <= lastMovingIdx; i++) {
                    if (!movingSet.has(visibleKeys[i])) nonMovingBefore++;
                }
                insertAt = Math.min(restKeys.length, nonMovingBefore + 1);
            }
        }

        const nextVisibleKeys = [
            ...restKeys.slice(0, insertAt),
            ...movingKeys,
            ...restKeys.slice(insertAt),
        ];
        return commitCustomOrder(nextVisibleKeys, { focusKey: keyStr });
    }

    function addNewEntry() {
        if (!workingWorld) return;
        const uid = allocateNextUid(workingWorld.entries);
        const keyStr = String(uid);
        const entry = newEntry(uid, allocateNextDisplayIndex(workingWorld.entries));
        workingWorld.entries[keyStr] = entry;
        expandedUids.add(keyStr);
        entryTokenMap.set(keyStr, 0);
        checkEntryDirty(keyStr);
        paintEditorHeaderMeta();

        const wrap = rootEl?.querySelector('#slm-entries');
        if (wrap && !entrySearch.trim() && wrap.querySelector('.slm-entry-card')) {
            const temp = document.createElement('div');
            temp.innerHTML = renderEntryCardHtml(keyStr, entry).trim();
            const card = temp.firstElementChild;
            wrap.appendChild(card);
            autoGrowTextarea(card.querySelector('textarea[data-field="content"]'));
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
            renderEntriesList();
            requestAnimationFrame(() => focusEntryInEditor(keyStr));
        }
    }

    function duplicateSingleEntry(keyStr) {
        const src = workingWorld?.entries?.[keyStr];
        if (!src) return;
        const orderedBefore = Object.entries(workingWorld.entries)
            .filter(([, e]) => e && typeof e === 'object')
            .sort(compareEntriesCustom);
        const srcPos = orderedBefore.findIndex(([k]) => k === keyStr);

        const newUid = allocateNextUid(workingWorld.entries);
        const newKey = String(newUid);
        const clone = deepClone(src);
        clone.uid = newUid;
        clone.comment = `${clone.comment || '未命名条目'} (副本)`;

        if (srcPos !== -1) {
            const nextOrdered = [
                ...orderedBefore.slice(0, srcPos + 1).map(([k]) => k),
                newKey,
                ...orderedBefore.slice(srcPos + 1).map(([k]) => k),
            ];
            workingWorld.entries[newKey] = clone;
            nextOrdered.forEach((k, idx) => {
                if (workingWorld.entries[k]) workingWorld.entries[k].displayIndex = idx;
            });
        } else {
            clone.displayIndex = allocateNextDisplayIndex(workingWorld.entries);
            workingWorld.entries[newKey] = clone;
        }

        expandedUids.add(newKey);
        entryTokenMap.set(newKey, entryTokenMap.get(keyStr) ?? estimateTokens(clone.content));
        recomputeAllDirty();
        paintEditorHeaderMeta();

        const wrap = rootEl?.querySelector('#slm-entries');
        const srcCard = findByUid(wrap, '.slm-entry-card', keyStr);
        if (srcCard && !entrySearch.trim()) {
            const temp = document.createElement('div');
            temp.innerHTML = renderEntryCardHtml(newKey, clone).trim();
            const freshCard = temp.firstElementChild;
            if (typeof srcCard.after === 'function') {
                srcCard.after(freshCard);
            } else {
                srcCard.insertAdjacentElement?.('afterend', freshCard);
            }
            autoGrowTextarea(freshCard.querySelector('textarea[data-field="content"]'));
            freshCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
            renderEntriesList();
        }
    }

    async function deleteSingleEntry(keyStr) {
        const entry = workingWorld?.entries?.[keyStr];
        if (!entry) return;
        const ok = await confirmDialog({
            title: '删除世界书条目？',
            message: `确定从当前世界书中删除条目“${entryTitle(entry)}”吗？`,
            confirmLabel: '删除条目',
            danger: true,
        });
        if (!ok) return;

        delete workingWorld.entries[keyStr];
        expandedUids.delete(keyStr);
        advancedUids.delete(keyStr);
        selectedEntryKeys.delete(keyStr);
        entryTokenMap.delete(keyStr);
        checkEntryDirty(keyStr);
        paintEditorHeaderMeta();

        const wrap = rootEl?.querySelector('#slm-entries');
        const card = findByUid(wrap, '.slm-entry-card', keyStr);
        if (card && Object.keys(workingWorld.entries).length > 0) {
            card.remove();
            if (!wrap.querySelector('.slm-entry-card')) renderEntriesList();
            else renderBatchBar();
        } else {
            renderEntriesList();
        }
        refreshWorldTokenSummaryAsync();
    }

    function updateEntryFieldValue(keyStr, field, type, rawVal) {
        const entry = workingWorld?.entries?.[keyStr];
        if (!entry) return;
        let val;
        switch (type) {
            case 'bool': val = Boolean(rawVal); break;
            case 'number': val = rawVal === '' ? 0 : Number(rawVal); break;
            case 'number-null': val = rawVal === '' ? null : Number(rawVal); break;
            case 'int': val = Number(rawVal) || 0; break;
            case 'tristate': val = rawVal === '' ? null : rawVal === 'true'; break;
            default: val = String(rawVal ?? '');
        }
        entry[field] = val;
        if (field === 'comment') {
            entry.addMemo = Boolean(String(val).trim());
        }
        checkEntryDirty(keyStr);
    }

    function handleInsertReference(keyStr) {
        const refApi = globalThis.STReferencePanel;
        if (typeof refApi?.open !== 'function') {
            showToast('未检测到引用面板 (ST-Reference-Panel) 插件', 'warning');
            return;
        }
        const entry = workingWorld?.entries?.[keyStr];
        if (!entry) return;

        const wrap = rootEl?.querySelector('#slm-entries');
        const card = findByUid(wrap, '.slm-entry-card', keyStr);
        const ta = card?.querySelector('textarea[data-field="content"]');
        const savedStart = typeof ta?.selectionStart === 'number' ? ta.selectionStart : (entry.content || '').length;
        const savedEnd = typeof ta?.selectionEnd === 'number' ? ta.selectionEnd : savedStart;
        const targetWorldSnapshot = currentWorld;

        refApi.open({
            tab: 'worlds',
            onInsert: (template) => {
                if (!template || currentWorld !== targetWorldSnapshot || !workingWorld?.entries?.[keyStr]) return;
                const liveCard = findByUid(rootEl?.querySelector('#slm-entries'), '.slm-entry-card', keyStr);
                const liveTa = liveCard?.querySelector('textarea[data-field="content"]');
                const text = String(template);

                if (liveTa) {
                    const s = typeof liveTa.selectionStart === 'number' ? liveTa.selectionStart : savedStart;
                    const e = typeof liveTa.selectionEnd === 'number' ? liveTa.selectionEnd : savedEnd;
                    if (typeof liveTa.setRangeText === 'function') {
                        liveTa.setRangeText(text, s, e, 'end');
                    } else {
                        const cur = String(liveTa.value ?? '');
                        liveTa.value = cur.slice(0, s) + text + cur.slice(e);
                        liveTa.selectionStart = s + text.length;
                        liveTa.selectionEnd = s + text.length;
                    }
                    workingWorld.entries[keyStr].content = liveTa.value;
                    autoGrowTextarea(liveTa);
                    if (typeof liveTa.focus === 'function') liveTa.focus();
                } else {
                    const prev = String(workingWorld.entries[keyStr].content ?? '');
                    workingWorld.entries[keyStr].content = prev.slice(0, savedStart) + text + prev.slice(savedEnd);
                    refreshSingleEntryCard(keyStr);
                }

                entryTokenMap.set(keyStr, estimateTokens(workingWorld.entries[keyStr].content));
                checkEntryDirty(keyStr);
                refreshSingleEntryCard(keyStr, { headerOnly: true });
                paintEditorHeaderMeta();
                refreshWorldTokenSummaryAsync();
                showToast('已将引用表达式插入当前条目正文', 'success', 2400);
            },
        });
    }

    // ==========================================
    // Batch Operations (Copy / Move / Toggle / Params / Delete)
    // ==========================================

    async function handleBatchTransfer(move = false) {
        if (!currentWorld || !workingWorld || !selectedEntryKeys.size) return;
        const keys = [...selectedEntryKeys].filter(k => Object.hasOwn(workingWorld.entries, k));
        if (!keys.length) return;

        const pick = await pickTargetWorldDialog({
            title: move ? `移动 ${keys.length} 条条目到其他世界书` : `复制 ${keys.length} 条条目到其他世界书`,
            description: move
                ? `选中的 ${keys.length} 条条目将被追加到目标世界书（自动分配不冲突的 UID），并从当前“${currentWorld}”中移除：`
                : `选中的 ${keys.length} 条条目将被复制到目标世界书（自动分配不冲突的 UID），当前世界书保持不变：`,
            worlds: worldsList,
            excludeWorld: currentWorld,
            getEntryCount: id => adapter.getCachedEntryCount(id),
            confirmLabel: move ? '确认移动' : '确认复制',
        });
        if (!pick) return;

        const { targetWorld, createNew } = pick;
        let targetRaw = { entries: {} };
        if (!createNew) {
            targetRaw = await adapter.getWorldData(targetWorld);
            if (!targetRaw) {
                showToast(`读取目标世界书“${targetWorld}”失败`, 'error');
                return;
            }
        }

        const wasSourceClean = !dirty;
        const result = transferEntriesBetweenWorlds(workingWorld, targetRaw, keys, { move });

        const okTarget = await adapter.saveWorldData(targetWorld, result.targetWorld, { refreshListUI: createNew });
        if (!okTarget) {
            showToast(`写入目标世界书“${targetWorld}”失败`, 'error');
            return;
        }
        fullTextWorldCache.set(targetWorld, deepClone(result.targetWorld));

        if (createNew) {
            await refreshWorldCatalog({ keepSelection: true });
        } else {
            renderWorldList();
        }

        if (move) {
            workingWorld = result.sourceWorld;
            for (const k of keys) {
                selectedEntryKeys.delete(k);
                expandedUids.delete(k);
                advancedUids.delete(k);
                entryTokenMap.delete(k);
            }
            recomputeAllDirty();

            // If source book had no other unsaved changes, persist source immediately so move is atomic!
            if (wasSourceClean && (await confirmDiskDivergence(currentWorld))) {
                const okSrc = await adapter.saveWorldData(currentWorld, workingWorld);
                if (okSrc) {
                    const freshDisk = await adapter.getWorldData(currentWorld);
                    diskSnapshot = freshDisk ? JSON.stringify(freshDisk) : JSON.stringify(workingWorld);
                    fullTextWorldCache.set(currentWorld, deepClone(workingWorld));
                    resetSnapshotsFromWorking();
                }
            }

            renderEditor();
            renderWorldList();
            showToast(
                dirty
                    ? `已将 ${result.movedCount} 条移入“${targetWorld}”（当前书尚有其他未保存修改，请点击保存落盘）`
                    : `已将 ${result.movedCount} 条移动至“${targetWorld}”并同步双端缓存`,
                'success',
                4200,
            );
        } else {
            showToast(`已将 ${result.transferredCount} 条复制至“${targetWorld}”`, 'success');
        }
    }

    function handleBatchEnableDisable(disableVal) {
        if (!workingWorld?.entries || !selectedEntryKeys.size) return;
        let touched = 0;
        for (const k of selectedEntryKeys) {
            const e = workingWorld.entries[k];
            if (!e || Boolean(e.disable) === disableVal) continue;
            e.disable = disableVal;
            checkEntryDirty(k);
            refreshSingleEntryCard(k, { headerOnly: true });
            touched++;
        }
        if (touched > 0) {
            paintEditorHeaderMeta();
            refreshWorldTokenSummaryAsync();
            showToast(`已批量${disableVal ? '禁用' : '启用'} ${touched} 条条目`, 'success', 2200);
        }
    }

    async function handleBatchEditParams() {
        if (!workingWorld?.entries || !selectedEntryKeys.size) return;
        const keys = [...selectedEntryKeys].filter(k => Object.hasOwn(workingWorld.entries, k));
        if (!keys.length) return;
        const patch = await batchEditEntriesDialog({ selectedCount: keys.length });
        if (!patch) return;

        const res = applyBatchPatchToEntries(workingWorld, keys, patch);
        workingWorld = res.worldData;
        recomputeAllDirty();
        renderEntriesList();
        paintEditorHeaderMeta();
        refreshWorldTokenSummaryAsync();
        showToast(`已批量更新 ${res.updated} 条条目的参数`, 'success');
    }

    async function handleBatchDelete() {
        if (!workingWorld?.entries || !selectedEntryKeys.size) return;
        const keys = [...selectedEntryKeys].filter(k => Object.hasOwn(workingWorld.entries, k));
        if (!keys.length) return;
        const ok = await confirmDialog({
            title: '批量删除条目？',
            message: `确定从当前世界书中删除选中的 ${keys.length} 条条目吗？`,
            confirmLabel: `删除 ${keys.length} 条`,
            danger: true,
        });
        if (!ok) return;

        for (const k of keys) {
            delete workingWorld.entries[k];
            selectedEntryKeys.delete(k);
            expandedUids.delete(k);
            advancedUids.delete(k);
            entryTokenMap.delete(k);
        }
        recomputeAllDirty();
        renderEntriesList();
        paintEditorHeaderMeta();
        refreshWorldTokenSummaryAsync();
    }

    // ==========================================
    // Folder & Tag UI Handlers
    // ==========================================

    async function handleCreateFolder() {
        if (!folderStore.isReady()) return;
        const name = await promptDialog({
            title: '新建文件夹',
            label: '文件夹名称',
            placeholder: '例如：核心设定、全局预设、跑团规则…',
            confirmLabel: '创建',
            validate(v) {
                if (!v) return '文件夹名称不能为空';
                if (['uncategorized', '未分类'].includes(v.toLowerCase())) return '“未分类”为系统保留名称';
                if (folderStore.getFolders().some(f => f.name.toLowerCase() === v.toLowerCase())) return '已存在同名文件夹';
                return '';
            },
        });
        if (!name) return;
        try {
            await folderStore.createFolder(name);
            renderWorldList();
        } catch (err) {
            showToast(err.message || '新建文件夹失败', 'error');
        }
    }

    async function handleRenameFolder(folderId) {
        const folder = folderStore.getFolders().find(f => f.id === folderId);
        if (!folder) return;
        const name = await promptDialog({
            title: '重命名文件夹',
            label: '文件夹名称',
            initialValue: folder.name,
            confirmLabel: '保存',
            validate(v) {
                if (!v) return '文件夹名称不能为空';
                if (['uncategorized', '未分类'].includes(v.toLowerCase())) return '“未分类”为系统保留名称';
                if (folderStore.getFolders().some(f => f.id !== folderId && f.name.toLowerCase() === v.toLowerCase())) return '已存在同名文件夹';
                return '';
            },
        });
        if (!name || name === folder.name) return;
        try {
            await folderStore.renameFolder(folderId, name);
            renderWorldList();
        } catch (err) {
            showToast(err.message || '重命名文件夹失败', 'error');
        }
    }

    async function handleDeleteFolder(folderId) {
        const folder = folderStore.getFolders().find(f => f.id === folderId);
        if (!folder) return;
        const count = worldsList.filter(w => folderStore.folderFor(w.file_id) === folderId).length;
        // Pass raw folder.name (plain text) to confirmDialog — ZERO HTML double-escaping (#P2-1 fix!)
        const ok = await confirmDialog({
            title: '删除文件夹？',
            message: `确定删除文件夹“${folder.name}”吗？其中的 ${count} 本世界书不会被删除，将自动移回“未分类”。`,
            confirmLabel: '删除文件夹',
            danger: true,
        });
        if (!ok) return;
        try {
            await folderStore.deleteFolder(folderId);
            renderWorldList();
        } catch (err) {
            showToast(err.message || '删除文件夹失败', 'error');
        }
    }

    function handleToggleFolder(folderId) {
        if (hasWorldFilters() || !folderStore.isReady()) return;
        const p = folderStore.toggleFolder(folderId, () => {
            renderWorldList();
        });
        // Optimistic immediate repaint — 0ms UI response without waiting on upload (#9 A.2 fix!)
        renderWorldList();
        p.catch(err => {
            showToast(err.message || '保存文件夹折叠状态失败', 'error');
        });
    }

    async function handleMoveWorldFolder(worldName) {
        if (!folderStore.isReady()) return;
        const choice = await moveWorldFolderDialog({
            worldName,
            folders: folderStore.getFolders(),
            currentFolderId: folderStore.folderFor(worldName),
        });
        if (!choice) return;
        try {
            const res = await folderStore.moveWorlds([worldName], choice.folderId, {
                createFolderName: choice.createFolderName,
            });
            renderWorldList();
            if (res?.created) {
                showToast(`已新建文件夹“${res.folderName}”并移入“${worldName}”`, 'success', 2600);
            }
        } catch (err) {
            showToast(err.message || '移动世界书失败', 'error');
        }
    }

    function toggleWorldBatchMode(forceState) {
        const next = typeof forceState === 'boolean' ? forceState : !worldBatchMode;
        if (next && !folderStore.isReady()) return;
        worldBatchMode = next;
        if (!worldBatchMode) {
            selectedWorlds.clear();
            lastClickedWorldId = null;
        }
        renderWorldList();
    }

    function applyWorldSelection(worldId, checked, shiftKey = false) {
        if (!worldId) return;
        if (shiftKey && lastClickedWorldId !== null) {
            const orderedIds = visibleSortedWorlds().map(w => w.file_id);
            const i1 = orderedIds.indexOf(lastClickedWorldId);
            const i2 = orderedIds.indexOf(worldId);
            if (i1 !== -1 && i2 !== -1) {
                const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
                for (let i = lo; i <= hi; i++) {
                    if (checked) selectedWorlds.add(orderedIds[i]);
                    else selectedWorlds.delete(orderedIds[i]);
                }
                lastClickedWorldId = worldId;
                renderWorldList();
                return;
            }
        }
        if (checked) selectedWorlds.add(worldId);
        else selectedWorlds.delete(worldId);
        lastClickedWorldId = worldId;
        renderWorldList();
    }

    async function handleBatchMoveWorldsFolder() {
        if (!folderStore.isReady()) return;
        const validIds = new Set(worldsList.map(w => w.file_id));
        const targets = [...selectedWorlds].filter(id => validIds.has(id));
        if (!targets.length) return;

        const folderIds = new Set(targets.map(id => folderStore.folderFor(id)));
        const commonFolderId = folderIds.size === 1 ? [...folderIds][0] : '';

        const choice = await moveWorldFolderDialog({
            worldNames: targets,
            folders: folderStore.getFolders(),
            currentFolderId: commonFolderId,
        });
        if (!choice) return;

        try {
            const res = await folderStore.moveWorlds(targets, choice.folderId, {
                createFolderName: choice.createFolderName,
            });
            selectedWorlds.clear();
            lastClickedWorldId = null;
            renderWorldList();
            if (res) {
                showToast(
                    res.created
                        ? `已新建文件夹“${res.folderName}”并移入 ${res.count} 本世界书`
                        : `已将 ${res.count} 本世界书移入“${res.folderName}”`,
                    'success',
                    2800,
                );
            }
        } catch (err) {
            showToast(err.message || '批量移动世界书失败', 'error');
        }
    }

    async function handleEditWorldTags(worldName) {
        if (!folderStore.isReady()) return;
        const allKnown = getWorldTagOptions().filter(t => t.count > 0).map(t => t.tag);
        const nextTags = await editWorldTagsDialog({
            worldName,
            currentTags: folderStore.getTags(worldName),
            allKnownTags: allKnown,
        });
        if (nextTags === null) return;
        try {
            await folderStore.setTags(worldName, nextTags);
            renderWorldList();
        } catch (err) {
            showToast(err.message || '保存世界书标签失败', 'error');
        }
    }

    // ==========================================
    // Event Wiring
    // ==========================================

    function attachWorkbenchEvents() {
        if (!rootEl) return;

        // Sidebar search (150ms debounce + IME composition guard)
        const worldSearchEl = rootEl.querySelector('#slm-world-search');
        let worldComposing = false;
        worldSearchEl?.addEventListener('compositionstart', () => { worldComposing = true; });
        worldSearchEl?.addEventListener('compositionend', () => {
            worldComposing = false;
            worldSearch = worldSearchEl.value;
            debouncedSidebarSearch();
        });
        worldSearchEl?.addEventListener('input', () => {
            if (worldComposing) return;
            worldSearch = worldSearchEl.value;
            debouncedSidebarSearch();
        });

        rootEl.querySelector('#slm-fulltext-toggle')?.addEventListener('click', () => {
            fullTextMode = !fullTextMode;
            if (fullTextMode && worldSearch.trim()) {
                runFullTextSearch();
            } else {
                ++fullTextRunId;
                fullTextSearching = false;
                fullTextProgress = '';
                fullTextHitsMap = new Map();
                renderWorldList();
            }
        });

        rootEl.querySelector('#slm-world-sort')?.addEventListener('change', e => {
            worldSort = e.target.value;
            renderWorldList();
        });

        rootEl.querySelector('#slm-tag-filter-btn')?.addEventListener('click', () => {
            tagFilterOpen = !tagFilterOpen;
            renderTagFilterPanel();
        });
        rootEl.querySelector('#slm-tag-search')?.addEventListener('input', e => {
            tagFilterSearch = e.target.value;
            renderTagFilterPanel();
        });
        rootEl.querySelector('#slm-tag-match')?.addEventListener('change', e => {
            worldTagMatch = e.target.value === 'any' ? 'any' : 'all';
            if (fullTextMode && worldSearch.trim()) runFullTextSearch();
            else renderWorldList();
        });
        rootEl.querySelector('#slm-untagged-only')?.addEventListener('change', e => {
            untaggedOnly = e.target.checked;
            if (untaggedOnly) selectedWorldTags.clear();
            if (fullTextMode && worldSearch.trim()) runFullTextSearch();
            else renderWorldList();
        });
        rootEl.querySelector('#slm-tag-options')?.addEventListener('change', e => {
            const key = e.target.dataset?.tagKey;
            if (key === undefined) return;
            if (e.target.checked) selectedWorldTags.add(key);
            else selectedWorldTags.delete(key);
            untaggedOnly = false;
            if (fullTextMode && worldSearch.trim()) runFullTextSearch();
            else renderWorldList();
        });
        rootEl.querySelector('#slm-clear-tags')?.addEventListener('click', () => {
            selectedWorldTags.clear();
            untaggedOnly = false;
            if (fullTextMode && worldSearch.trim()) runFullTextSearch();
            else renderWorldList();
        });

        rootEl.querySelector('#slm-import-input')?.addEventListener('change', e => {
            importWorldFiles(e.target.files);
            e.target.value = '';
        });

        // Inline new world input keydown / focusout (surgical removal without swallowing clicks!)
        const worldListEl = rootEl.querySelector('#slm-world-list');
        worldListEl?.addEventListener('keydown', e => {
            if (e.target.id !== 'slm-new-world-input') return;
            if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                commitWorldCreate(e.target.value);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                creatingNewWorld = false;
                rootEl.querySelector('#slm-new-world-row')?.remove();
            }
        });
        worldListEl?.addEventListener('focusout', e => {
            if (e.target.id === 'slm-new-world-input' && creatingNewWorld) {
                const val = e.target.value;
                queueMicrotask(() => {
                    if (creatingNewWorld) commitWorldCreate(val);
                });
            }
        });

        // Desktop sidebar drag-resizer
        const resizer = rootEl.querySelector('#slm-sidebar-resizer');
        resizer?.addEventListener('pointerdown', e => {
            e.preventDefault();
            resizer.setPointerCapture(e.pointerId);
            const onMove = ev => {
                const rect = rootEl.getBoundingClientRect();
                const nextW = Math.min(520, Math.max(220, Math.round(ev.clientX - rect.left)));
                rootEl.style.setProperty('--slm-sidebar-width', `${nextW}px`);
            };
            const onUp = ev => {
                resizer.releasePointerCapture(ev.pointerId);
                resizer.removeEventListener('pointermove', onMove);
                resizer.removeEventListener('pointerup', onUp);
                const w = parseInt(rootEl.style.getPropertyValue('--slm-sidebar-width'), 10);
                if (Number.isFinite(w)) adapter.updateSettings({ sidebarWidth: w });
            };
            resizer.addEventListener('pointermove', onMove);
            resizer.addEventListener('pointerup', onUp);
        });

        // Delegated clicks across the workbench
        rootEl.addEventListener('click', onWorkbenchClick);
        rootEl.addEventListener('dblclick', e => {
            if (e.target.id === 'slm-world-title') promptRenameCurrentWorld();
        });

        // Editor delegated input / change / keydown
        const editorPane = rootEl.querySelector('#slm-editor-pane');
        let entrySearchComposing = false;
        editorPane?.addEventListener('compositionstart', e => {
            if (e.target.id === 'slm-entry-search') entrySearchComposing = true;
        });
        editorPane?.addEventListener('compositionend', e => {
            if (e.target.id === 'slm-entry-search') {
                entrySearchComposing = false;
                entrySearch = e.target.value;
                debouncedEntrySearch();
            }
        });
        editorPane?.addEventListener('input', e => {
            const t = e.target;
            if (t.id === 'slm-entry-search') {
                if (entrySearchComposing) return;
                entrySearch = t.value;
                debouncedEntrySearch();
                return;
            }
            if (t.dataset?.action === 'add-pill') return;
            const field = t.dataset?.field;
            if (!field) return;
            const type = t.dataset.type || 'string';
            if (type === 'bool' || type === 'int' || type === 'tristate') return;
            const keyStr = t.dataset.uid;
            updateEntryFieldValue(keyStr, field, type, t.value);
            if (field === 'content') {
                autoGrowTextarea(t);
                const approx = estimateTokens(t.value);
                entryTokenMap.set(keyStr, approx);
                const badge = findByUid(rootEl, '.slm-entry-tok-badge', keyStr);
                if (badge) badge.textContent = `~${approx} Tokens`;
                refreshSingleEntryCard(keyStr, { headerOnly: true });
                debouncedTokenRefresh();
            } else if (field === 'comment' || field === 'order' || field === 'outletName' || field === 'depth') {
                refreshSingleEntryCard(keyStr, { headerOnly: true });
            }
        });

        editorPane?.addEventListener('pointerdown', e => {
            const handle = e.target?.closest?.('[data-drag-handle]');
            if (!handle || entrySort !== 'custom' || (e.button !== undefined && e.button !== 0)) return;
            const dragKey = handle.dataset.dragHandle;
            if (!dragKey || !workingWorld?.entries) return;

            const visibleKeys = sortedFilteredEntries().map(([k]) => k);
            if (visibleKeys.length < 2 || !visibleKeys.includes(dragKey)) return;

            const movingSet = selectedEntryKeys.has(dragKey) && selectedEntryKeys.size > 1
                ? new Set(visibleKeys.filter(k => selectedEntryKeys.has(k)))
                : new Set([dragKey]);
            const movingKeys = visibleKeys.filter(k => movingSet.has(k));
            const restKeys = visibleKeys.filter(k => !movingSet.has(k));
            if (!movingKeys.length || !restKeys.length) return;

            const wrap = rootEl?.querySelector('#slm-entries');
            if (!wrap) return;

            e.preventDefault();
            cleanupEntryDrag();

            wrap.classList.add('slm-dragging-active');
            for (const k of movingKeys) {
                findByUid(wrap, '.slm-entry-card', k)?.classList.add('slm-card-dragging');
            }

            const restCards = [...wrap.querySelectorAll('.slm-entry-card')]
                .filter(c => !movingSet.has(c.dataset.uid));

            const st = {
                pane: editorPane,
                pointerId: e.pointerId,
                startY: Number(e.clientY) || 0,
                lastY: Number(e.clientY) || 0,
                moved: false,
                dropTarget: null,
                scrollDelta: 0,
                rafId: null,
                onMove: null,
                onUp: null,
                onCancel: null,
            };

            const updateDropTarget = (clientY) => {
                if (st.dropTarget?.card) {
                    st.dropTarget.card.classList.remove('slm-drop-before', 'slm-drop-after');
                }
                let nextTarget = null;
                for (const card of restCards) {
                    const rect = typeof card.getBoundingClientRect === 'function'
                        ? card.getBoundingClientRect()
                        : null;
                    if (rect && rect.height > 0) {
                        if (clientY < rect.top + rect.height / 2) {
                            nextTarget = { key: card.dataset.uid, pos: 'before', card };
                            break;
                        }
                    }
                }
                if (!nextTarget && restCards.length > 0) {
                    const last = restCards[restCards.length - 1];
                    nextTarget = { key: last.dataset.uid, pos: 'after', card: last };
                }
                st.dropTarget = nextTarget;
                if (nextTarget?.card) {
                    nextTarget.card.classList.add(nextTarget.pos === 'before' ? 'slm-drop-before' : 'slm-drop-after');
                }
            };

            const stepAutoScroll = () => {
                if (activeEntryDrag !== st) return;
                st.rafId = null;
                if (!st.scrollDelta) return;
                const scrollEl = rootEl?.querySelector('#slm-entries-scroll');
                if (scrollEl && typeof scrollEl.scrollTop === 'number') {
                    scrollEl.scrollTop += st.scrollDelta;
                    updateDropTarget(st.lastY);
                }
                if (typeof globalThis.requestAnimationFrame === 'function') {
                    st.rafId = globalThis.requestAnimationFrame(stepAutoScroll);
                }
            };

            st.onMove = (ev) => {
                if (st.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== st.pointerId) return;
                const y = Number(ev.clientY) || 0;
                st.lastY = y;
                if (!st.moved && Math.abs(y - st.startY) >= 2) {
                    st.moved = true;
                }
                updateDropTarget(y);

                const scrollEl = rootEl?.querySelector('#slm-entries-scroll');
                const sRect = typeof scrollEl?.getBoundingClientRect === 'function'
                    ? scrollEl.getBoundingClientRect()
                    : null;
                const edgeZone = 56;
                if (sRect && sRect.height > edgeZone * 2) {
                    if (y < sRect.top + edgeZone) {
                        const ratio = Math.min(1, (sRect.top + edgeZone - y) / edgeZone);
                        st.scrollDelta = -Math.max(3, Math.round(ratio * 14));
                    } else if (y > sRect.bottom - edgeZone) {
                        const ratio = Math.min(1, (y - (sRect.bottom - edgeZone)) / edgeZone);
                        st.scrollDelta = Math.max(3, Math.round(ratio * 14));
                    } else {
                        st.scrollDelta = 0;
                    }
                    if (st.scrollDelta !== 0 && st.rafId === null && typeof globalThis.requestAnimationFrame === 'function') {
                        st.rafId = globalThis.requestAnimationFrame(stepAutoScroll);
                    }
                }
            };

            st.onUp = (ev) => {
                if (st.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== st.pointerId) return;
                const finalTarget = st.dropTarget;
                const didMove = st.moved;
                cleanupEntryDrag();
                if (!didMove || !finalTarget) return;
                const idx = restKeys.indexOf(finalTarget.key);
                if (idx === -1) return;
                const insertAt = finalTarget.pos === 'before' ? idx : idx + 1;
                const nextVisibleKeys = [
                    ...restKeys.slice(0, insertAt),
                    ...movingKeys,
                    ...restKeys.slice(insertAt),
                ];
                commitCustomOrder(nextVisibleKeys, { focusKey: dragKey });
            };

            st.onCancel = (ev) => {
                if (st.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== st.pointerId) return;
                cleanupEntryDrag();
            };

            activeEntryDrag = st;
            try { editorPane.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
            editorPane.addEventListener('pointermove', st.onMove);
            editorPane.addEventListener('pointerup', st.onUp);
            editorPane.addEventListener('pointercancel', st.onCancel);
        });

        editorPane?.addEventListener('change', e => {
            const t = e.target;
            if (t.id === 'slm-entry-sort') {
                cleanupEntryDrag();
                entrySort = VALID_ENTRY_SORTS.has(t.value) ? t.value : 'order';
                adapter.updateSettings?.({ entrySort });
                renderEntriesList();
                return;
            }
            if (t.id === 'slm-select-all-entries') {
                const visible = sortedFilteredEntries().map(([k]) => k);
                if (t.checked) visible.forEach(k => selectedEntryKeys.add(k));
                else visible.forEach(k => selectedEntryKeys.delete(k));
                renderEntriesList();
                return;
            }
            if (t.dataset?.action === 'toggle-trigger') {
                const keyStr = t.dataset.uid;
                const trig = t.dataset.trigger;
                const entry = workingWorld?.entries?.[keyStr];
                if (!entry || !trig) return;
                const set = new Set(Array.isArray(entry.triggers) ? entry.triggers : []);
                if (t.checked) set.add(trig);
                else set.delete(trig);
                entry.triggers = [...set];
                t.closest('.slm-trigger-chip')?.classList.toggle('slm-active', t.checked);
                checkEntryDirty(keyStr);
                refreshSingleEntryCard(keyStr, { headerOnly: true });
                return;
            }
            if (t.dataset?.action === 'charfilter-mode') {
                const keyStr = t.dataset.uid;
                const entry = workingWorld?.entries?.[keyStr];
                if (!entry) return;
                entry.characterFilter = normalizeCharacterFilter(entry.characterFilter);
                entry.characterFilter.isExclude = t.value === 'exclude';
                checkEntryDirty(keyStr);
                return;
            }

            if (t.dataset?.action === 'add-pill') return;

            const field = t.dataset?.field;
            if (!field) return;
            const keyStr = t.dataset.uid;
            const type = t.dataset.type || 'string';
            const raw = type === 'bool' ? t.checked : t.value;
            updateEntryFieldValue(keyStr, field, type, raw);

            if (field === 'position') {
                refreshSingleEntryCard(keyStr);
            } else if (field !== 'comment' && field !== 'content' && field !== 'order' && field !== 'outletName' && field !== 'depth') {
                refreshSingleEntryCard(keyStr, { headerOnly: true });
            }
        });

        editorPane?.addEventListener('keydown', e => {
            const t = e.target;
            if (t.dataset?.action !== 'add-pill') return;
            if (e.isComposing) return;
            const keyStr = t.dataset.uid;
            const field = t.dataset.field;
            const entry = workingWorld?.entries?.[keyStr];
            if (!entry) return;

            if (e.key === 'Enter') {
                e.preventDefault();
                commitPillInput(t);
            } else if ((e.key === ',' || e.key === '，') && !isIncompleteRegexToken(t.value)) {
                e.preventDefault();
                commitPillInput(t);
            } else if (e.key === 'Backspace' && t.value === '') {
                const arr = getEntryPillArray(entry, field);
                if (arr.length > 0) {
                    e.preventDefault();
                    arr.pop();
                    checkEntryDirty(keyStr);
                    const card = findByUid(rootEl?.querySelector('#slm-entries'), '.slm-entry-card', keyStr);
                    if (!syncPillBoxDOM(card, keyStr, field, arr)) {
                        refreshSingleEntryCard(keyStr);
                    } else {
                        syncEntryHeaderAfterPillChange(keyStr, field);
                    }
                }
            }
        });

        editorPane?.addEventListener('paste', e => {
            const t = e.target;
            if (t.dataset?.action !== 'add-pill') return;
            const pasted = e.clipboardData?.getData?.('text') ?? '';
            if (!pasted) return;
            const tokens = splitKeywordTokens(pasted);
            const hasDelimiter = tokens.length > 1 || (/[,，\r\n]/.test(pasted) && !isIncompleteRegexToken(pasted));
            if (!hasDelimiter) return;
            e.preventDefault();
            const cur = String(t.value ?? '');
            const s = typeof t.selectionStart === 'number' ? t.selectionStart : cur.length;
            const end = typeof t.selectionEnd === 'number' ? t.selectionEnd : cur.length;
            t.value = cur.slice(0, s) + pasted + cur.slice(end);
            commitPillInput(t);
        });

        editorPane?.addEventListener('focusout', e => {
            const t = e.target;
            if (t.dataset?.action !== 'add-pill') return;
            if (String(t.value ?? '').trim()) {
                commitPillInput(t);
            }
        });

        // Scoped keyboard shortcuts (Ctrl+S save, ArrowUp/Down world navigation, Escape close menu)
        rootEl.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                saveCurrentWorld();
                return;
            }
            if (e.key === 'Escape' && !e.isComposing && !hasOpenSubModal()) {
                const menu = rootEl.querySelector('#slm-more-menu');
                if (menu && !menu.classList.contains('slm-hidden')) {
                    e.preventDefault();
                    e.stopPropagation();
                    menu.classList.add('slm-hidden');
                    return;
                }
                if (tagFilterOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    tagFilterOpen = false;
                    renderTagFilterPanel();
                    return;
                }
                if (worldBatchMode) {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleWorldBatchMode(false);
                    return;
                }
            }
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !hasOpenSubModal()) {
                const tag = e.target?.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
                const worlds = visibleSortedWorlds();
                if (!worlds.length) return;
                e.preventDefault();
                const idx = worlds.findIndex(w => w.file_id === currentWorld);
                const step = e.key === 'ArrowDown' ? 1 : -1;
                const nextIdx = idx === -1 ? (step > 0 ? 0 : worlds.length - 1) : (idx + step + worlds.length) % worlds.length;
                selectWorld(worlds[nextIdx].file_id);
            }
        });
    }

    const debouncedTokenRefresh = debounce(() => {
        paintEditorHeaderMeta();
        refreshWorldTokenSummaryAsync();
    }, 350);

    async function onWorkbenchClick(e) {
        if (!rootEl) return;

        // Close overflow dropdown when clicking outside it
        const moreMenu = rootEl.querySelector('#slm-more-menu');
        if (moreMenu && !moreMenu.classList.contains('slm-hidden') && !e.target.closest('.slm-dropdown-wrap')) {
            moreMenu.classList.add('slm-hidden');
        }

        // World batch selection checkboxes (individual & per-folder)
        const worldCheck = e.target.closest('input[data-action="toggle-world-select"]');
        if (worldCheck) {
            applyWorldSelection(worldCheck.dataset.world, worldCheck.checked, e.shiftKey);
            return;
        }
        const folderCheck = e.target.closest('input[data-action="toggle-folder-select"]');
        if (folderCheck) {
            const fid = folderCheck.dataset.folder;
            const group = groupedWorlds().find(g => g.id === fid);
            if (group) {
                for (const w of group.worlds) {
                    if (folderCheck.checked) selectedWorlds.add(w.file_id);
                    else selectedWorlds.delete(w.file_id);
                }
                lastClickedWorldId = null;
                renderWorldList();
            }
            return;
        }

        // Entry selection checkbox (supports Shift+Click range selection)
        const selInput = e.target.closest('input[data-action="select-entry"]');
        if (selInput) {
            const keyStr = selInput.dataset.uid;
            const checked = selInput.checked;
            if (e.shiftKey && lastClickedEntryKey !== null) {
                const orderedKeys = sortedFilteredEntries().map(([k]) => k);
                const i1 = orderedKeys.indexOf(lastClickedEntryKey);
                const i2 = orderedKeys.indexOf(keyStr);
                if (i1 !== -1 && i2 !== -1) {
                    const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
                    for (let i = lo; i <= hi; i++) {
                        const k = orderedKeys[i];
                        if (checked) selectedEntryKeys.add(k);
                        else selectedEntryKeys.delete(k);
                        refreshSingleEntryCard(k, { headerOnly: true });
                    }
                    lastClickedEntryKey = keyStr;
                    renderBatchBar();
                    return;
                }
            }
            if (checked) selectedEntryKeys.add(keyStr);
            else selectedEntryKeys.delete(keyStr);
            lastClickedEntryKey = keyStr;
            refreshSingleEntryCard(keyStr, { headerOnly: true });
            renderBatchBar();
            return;
        }

        const btn = e.target.closest('[data-action]');
        if (!btn) {
            const pillBox = e.target.closest('.slm-pill-box');
            if (pillBox) pillBox.querySelector('.slm-pill-input')?.focus();
            return;
        }
        const action = btn.dataset.action;

        switch (action) {
            case 'close-workbench':
                await close();
                break;
            case 'collapse-sidebar':
                rootEl.classList.add('slm-sidebar-collapsed');
                adapter.updateSettings({ sidebarCollapsed: true });
                break;
            case 'expand-sidebar':
                rootEl.classList.remove('slm-sidebar-collapsed');
                adapter.updateSettings({ sidebarCollapsed: false });
                break;
            case 'mobile-back':
                rootEl.classList.remove('slm-mobile-editing');
                break;
            case 'create-world':
                startInlineWorldCreate();
                break;
            case 'import-world':
                rootEl.querySelector('#slm-import-input')?.click();
                break;
            case 'create-folder':
                await handleCreateFolder();
                break;
            case 'toggle-folder':
                handleToggleFolder(btn.dataset.folder);
                break;
            case 'rename-folder':
                await handleRenameFolder(btn.dataset.folder);
                break;
            case 'delete-folder':
                await handleDeleteFolder(btn.dataset.folder);
                break;
            case 'move-world':
                await handleMoveWorldFolder(btn.dataset.world);
                break;
            case 'edit-tags':
                await handleEditWorldTags(btn.dataset.world);
                break;
            case 'toggle-world-batch':
                toggleWorldBatchMode();
                break;
            case 'select-all-worlds': {
                const filteredIds = filteredSortedWorlds().map(w => w.file_id);
                if (!filteredIds.length) break;
                const allSelected = filteredIds.every(id => selectedWorlds.has(id));
                if (allSelected) {
                    for (const id of filteredIds) selectedWorlds.delete(id);
                } else {
                    for (const id of filteredIds) selectedWorlds.add(id);
                }
                lastClickedWorldId = null;
                renderWorldList();
                break;
            }
            case 'clear-world-selection':
                selectedWorlds.clear();
                lastClickedWorldId = null;
                renderWorldList();
                break;
            case 'batch-move-worlds':
                await handleBatchMoveWorldsFolder();
                break;
            case 'select-world':
                if (worldBatchMode) {
                    const wid = btn.dataset.world;
                    applyWorldSelection(wid, !selectedWorlds.has(wid), e.shiftKey);
                } else {
                    await selectWorld(btn.dataset.world);
                }
                break;
            case 'jump-hit':
                await selectWorld(btn.dataset.world, { focusUid: btn.dataset.uid });
                break;
            case 'toggle-global': {
                if (!currentWorld) break;
                const nextState = !globalWorldsSet.has(currentWorld);
                const ok = await adapter.setWorldGlobalEnabled(currentWorld, nextState);
                if (!ok) {
                    showToast('切换全局世界书状态失败', 'error');
                    break;
                }
                if (nextState) globalWorldsSet.add(currentWorld);
                else globalWorldsSet.delete(currentWorld);
                paintEditorHeaderMeta();
                renderWorldList();
                showToast(
                    nextState ? `已全局启用“${currentWorld}”` : `已取消“${currentWorld}”的全局启用`,
                    'success',
                    2200,
                );
                break;
            }
            case 'bind-primary': {
                if (!currentWorld) break;
                const changed = await openBindingModal({
                    mode: 'primary',
                    worldName: currentWorld,
                    adapter,
                });
                if (changed) {
                    await rebuildRelationships();
                    paintEditorHeaderMeta();
                    renderWorldList();
                }
                break;
            }
            case 'bind-aux': {
                if (!currentWorld) break;
                const auxAvatars = (auxMap.get(currentWorld) || []).map(a => a.avatar);
                const changed = await openBindingModal({
                    mode: 'aux',
                    worldName: currentWorld,
                    adapter,
                    initialAuxAvatars: auxAvatars,
                });
                if (changed) {
                    await rebuildRelationships();
                    paintEditorHeaderMeta();
                    renderWorldList();
                }
                break;
            }
            case 'bind-chats':
            case 'manage-chat-links': {
                if (!currentWorld) break;
                await ensureChatIndex();
                const res = await openBindingModal({
                    mode: 'chats',
                    worldName: currentWorld,
                    adapter,
                    boundChats: chatBoundMap.get(currentWorld) || [],
                    initialChatTab: action === 'manage-chat-links' ? 'manage' : 'browse',
                });
                if (res?.changed) {
                    await ensureChatIndex({ force: true });
                }
                break;
            }
            case 'quick-unlink-primary': {
                const avatar = btn.dataset.avatar;
                const ch = (primaryMap.get(currentWorld) || []).find(x => x.avatar === avatar);
                const ok = await confirmDialog({
                    title: '解除主世界书关联？',
                    message: `确定解除角色“${ch?.name || avatar}”对“${currentWorld}”的主世界书绑定吗？（世界书本身不会被删除）`,
                    confirmLabel: '解除关联',
                    danger: true,
                });
                if (!ok) break;
                if (await adapter.setCharacterPrimaryWorld(avatar, '')) {
                    await rebuildRelationships();
                    paintEditorHeaderMeta();
                    renderWorldList();
                    showToast(`已解除与“${ch?.name || avatar}”的主世界书关联`, 'success');
                }
                break;
            }
            case 'quick-unlink-aux': {
                const avatar = btn.dataset.avatar;
                const ch = (auxMap.get(currentWorld) || []).find(x => x.avatar === avatar);
                const ok = await confirmDialog({
                    title: '移除附加世界书？',
                    message: `确定从角色“${ch?.name || avatar}”的附加世界书中移除“${currentWorld}”吗？`,
                    confirmLabel: '移除',
                    danger: true,
                });
                if (!ok) break;
                const books = await adapter.getCharacterAdditionalWorlds(avatar);
                if (await adapter.setCharacterAdditionalWorlds(avatar, books.filter(b => b !== currentWorld))) {
                    await rebuildRelationships();
                    paintEditorHeaderMeta();
                    renderWorldList();
                    showToast(`已从“${ch?.name || avatar}”的附加世界书中移除`, 'success');
                }
                break;
            }
            case 'quick-unbind-chat': {
                const avatar = btn.dataset.avatar;
                const charName = btn.dataset.charName || avatar;
                const fileName = btn.dataset.file;
                if (adapter.isChatOpenInST(avatar, fileName)) {
                    showToast('该单聊当前正在酒馆打开中，请先切换到其他聊天后再解除绑定', 'warning', 4500);
                    break;
                }
                const clean = String(fileName || '').replace(/\.jsonl$/i, '');
                const ok = await confirmDialog({
                    title: '解除单聊绑定？',
                    message: `确定解除角色“${charName}”的聊天“${clean}”与“${currentWorld}”的绑定吗？`,
                    confirmLabel: '解除绑定',
                    danger: true,
                });
                if (!ok) break;
                const res = await adapter.setChatBoundWorld({ avatar, name: charName }, fileName, '');
                if (!res.ok) {
                    showToast('解除单聊绑定失败', 'error');
                    break;
                }
                const rem = (chatBoundMap.get(currentWorld) || []).filter(c => !(c.avatar === avatar && c.file_name === fileName));
                if (rem.length) chatBoundMap.set(currentWorld, rem);
                else chatBoundMap.delete(currentWorld);
                paintEditorHeaderMeta();
                renderWorldList();
                showToast(`已解除聊天“${clean}”的绑定`, 'success');
                break;
            }
            case 'save-world':
                await saveCurrentWorld();
                break;
            case 'toggle-more-menu':
                rootEl.querySelector('#slm-more-menu')?.classList.toggle('slm-hidden');
                break;
            case 'rename-world':
                rootEl.querySelector('#slm-more-menu')?.classList.add('slm-hidden');
                await promptRenameCurrentWorld();
                break;
            case 'duplicate-world':
                rootEl.querySelector('#slm-more-menu')?.classList.add('slm-hidden');
                await duplicateCurrentWorld();
                break;
            case 'export-world':
                rootEl.querySelector('#slm-more-menu')?.classList.add('slm-hidden');
                exportCurrentWorld();
                break;
            case 'delete-world':
                rootEl.querySelector('#slm-more-menu')?.classList.add('slm-hidden');
                await deleteCurrentWorld();
                break;
            case 'toggle-expand-all': {
                const entries = sortedFilteredEntries();
                if (!entries.length) break;
                const allExp = entries.every(([k]) => expandedUids.has(k));
                if (allExp) entries.forEach(([k]) => expandedUids.delete(k));
                else entries.forEach(([k]) => expandedUids.add(k));
                renderEntriesList();
                break;
            }
            case 'add-entry':
                addNewEntry();
                break;
            case 'toggle-entry': {
                const k = btn.dataset.uid;
                if (expandedUids.has(k)) expandedUids.delete(k);
                else expandedUids.add(k);
                refreshSingleEntryCard(k);
                break;
            }
            case 'toggle-entry-enable': {
                const k = btn.dataset.uid;
                const entry = workingWorld?.entries?.[k];
                if (!entry) break;
                entry.disable = !entry.disable;
                checkEntryDirty(k);
                refreshSingleEntryCard(k, { headerOnly: true });
                paintEditorHeaderMeta();
                refreshWorldTokenSummaryAsync();
                break;
            }
            case 'set-entry-state': {
                const k = btn.dataset.uid;
                const st = btn.dataset.state;
                const entry = workingWorld?.entries?.[k];
                if (!entry) break;
                entry.constant = st === 'constant';
                entry.vectorized = st === 'vectorized';
                checkEntryDirty(k);
                refreshSingleEntryCard(k);
                paintEditorHeaderMeta();
                refreshWorldTokenSummaryAsync();
                break;
            }
            case 'toggle-advanced': {
                const k = btn.dataset.uid;
                if (advancedUids.has(k)) advancedUids.delete(k);
                else advancedUids.add(k);
                refreshSingleEntryCard(k);
                break;
            }
            case 'remove-pill': {
                const k = btn.dataset.uid;
                const field = btn.dataset.field;
                const idx = Number(btn.dataset.index);
                const entry = workingWorld?.entries?.[k];
                if (!entry || !field || !Number.isInteger(idx) || idx < 0) break;
                const arr = getEntryPillArray(entry, field);
                if (idx >= arr.length) break;
                arr.splice(idx, 1);
                checkEntryDirty(k);
                const card = findByUid(rootEl?.querySelector('#slm-entries'), '.slm-entry-card', k);
                if (!syncPillBoxDOM(card, k, field, arr, { keepInputValue: true })) {
                    refreshSingleEntryCard(k);
                } else {
                    syncEntryHeaderAfterPillChange(k, field);
                }
                break;
            }
            case 'insert-reference':
                handleInsertReference(btn.dataset.uid);
                break;
            case 'move-entry-up':
                stepMoveCustomEntry(btn.dataset.uid, -1, Boolean(e.shiftKey));
                break;
            case 'move-entry-down':
                stepMoveCustomEntry(btn.dataset.uid, 1, Boolean(e.shiftKey));
                break;
            case 'duplicate-entry':
                duplicateSingleEntry(btn.dataset.uid);
                break;
            case 'delete-entry':
                await deleteSingleEntry(btn.dataset.uid);
                break;
            case 'batch-copy':
                await handleBatchTransfer(false);
                break;
            case 'batch-move':
                await handleBatchTransfer(true);
                break;
            case 'batch-enable':
                handleBatchEnableDisable(false);
                break;
            case 'batch-disable':
                handleBatchEnableDisable(true);
                break;
            case 'batch-edit-params':
                await handleBatchEditParams();
                break;
            case 'batch-delete':
                await handleBatchDelete();
                break;
            case 'batch-clear':
                selectedEntryKeys.clear();
                renderEntriesList();
                break;
        }
    }

    // ==========================================
    // Lifecycle: Open / Close / Refresh / Dispose
    // ==========================================

    async function refreshWorldCatalog({ keepSelection = false, forceFolderReload = false } = {}) {
        try {
            await folderStore.load({ force: forceFolderReload });
            folderLoadError = false;
        } catch (err) {
            folderLoadError = true;
            console.warn('[ST-Lorebook-Manager] folder load failed:', err);
        }

        worldsList = await adapter.listWorlds();
        await rebuildRelationships();

        if (!keepSelection || (currentWorld && !worldsList.some(w => w.file_id === currentWorld))) {
            if (!keepSelection) {
                currentWorld = null;
                workingWorld = null;
                dirty = false;
                dirtyEntryKeys.clear();
            }
        }

        renderWorldList();
        backfillUncachedEntryCounts();
        ensureChatIndex();
    }

    async function open(options = {}) {
        if (disposed) return;
        const nativeBeforeClose = adapter.getNativeEditorState?.() || { worldName: '', drawerOpen: false };
        pendingLiveNativeWorld = nativeBeforeClose.drawerOpen ? (nativeBeforeClose.worldName || '') : '';
        const savedSort = adapter.getSettings?.()?.entrySort;
        if (VALID_ENTRY_SORTS.has(savedSort)) {
            entrySort = savedSort;
        }
        closeHostPanels();
        ensureWorkbenchDOM();
        attachViewportListeners();
        ensureHostDrawerObserver();
        syncWorkbenchViewportBounds();
        isOpenFlag = true;
        rootEl.classList.remove('slm-hidden');
        onOpenChange?.(true);
        options.onOpenChange?.(true);

        // Always force-reload folders from server on open to prevent multi-device/multi-tab clobbering (#12 Req 1!)
        await refreshWorldCatalog({ keepSelection: Boolean(currentWorld), forceFolderReload: true });

        const targetWorld = typeof options.world === 'string' ? options.world : null;
        if (targetWorld && worldsList.some(w => w.file_id === targetWorld)) {
            await selectWorld(targetWorld, {
                focusUid: options.uid,
                preferLiveNativeEditor: Boolean(pendingLiveNativeWorld && pendingLiveNativeWorld === targetWorld),
            });
        } else if (currentWorld && workingWorld) {
            paintEditorHeaderMeta();
        } else {
            renderEmptyEditor();
        }
    }

    async function close({ force = false, onOpenChange: localCb = null } = {}) {
        if (!isOpenFlag) return true;
        if (!force && !(await confirmUnsavedBeforeSwitch('关闭工作台'))) {
            return false;
        }

        cleanupEntryDrag();
        disposeAllDialogs();
        isOpenFlag = false;
        ++backfillToken;
        ++fullTextRunId;
        pendingLiveNativeWorld = '';
        rootEl?.classList.add('slm-hidden');

        // Release large buffers while closed
        currentWorld = null;
        workingWorld = null;
        diskSnapshot = '';
        originalEntrySnapshots.clear();
        dirtyEntryKeys.clear();
        dirty = false;
        selectedEntryKeys.clear();
        expandedUids.clear();
        advancedUids.clear();
        entryTokenMap.clear();
        fullTextWorldCache.clear();
        fullTextHitsMap.clear();
        invalidateChatIndex();

        onOpenChange?.(false);
        localCb?.(false);
        return true;
    }

    function bindExternalSyncEvents() {
        unsubscribers.push(
            adapter.onEvent('WORLDINFO_UPDATED', async (worldName, eventData) => {
                if (adapter.isSelfEmittingWorldUpdate?.()) return;
                if (worldName) fullTextWorldCache.delete(worldName);
                if (!isOpenFlag) return;

                await rebuildRelationships();
                renderWorldList();
                paintEditorHeaderMeta();

                // Real-time hot-sync when SillyTavern's built-in editor (or external macro) updates the open clean book
                if (worldName && worldName === currentWorld && workingWorld && !dirty) {
                    const seq = selectSeq;
                    const freshRaw = (eventData && typeof eventData === 'object' && !Array.isArray(eventData) && eventData.entries)
                        ? deepClone(eventData)
                        : await adapter.getWorldData(worldName);
                    if (!freshRaw || !isOpenFlag || currentWorld !== worldName || dirty || seq !== selectSeq) return;

                    cleanupEntryDrag();
                    diskSnapshot = JSON.stringify(freshRaw);
                    workingWorld = normalizeWorldData(freshRaw);
                    fullTextWorldCache.set(worldName, deepClone(workingWorld));
                    resetSnapshotsFromWorking();

                    const validKeys = new Set(Object.keys(workingWorld.entries || {}));
                    for (const setRef of [expandedUids, advancedUids, selectedEntryKeys]) {
                        for (const k of [...setRef]) {
                            if (!validKeys.has(k)) setRef.delete(k);
                        }
                    }
                    entryTokenMap.clear();
                    paintEditorHeaderMeta();
                    renderEntriesList();
                    refreshWorldTokenSummaryAsync();
                }
            }),
            adapter.onEvent('CHARACTER_EDITED', () => {
                if (isOpenFlag) {
                    rebuildRelationships().then(() => {
                        renderWorldList();
                        paintEditorHeaderMeta();
                    });
                }
            }),
            adapter.onEvent('CHAT_CHANGED', () => {
                if (isOpenFlag) {
                    rebuildRelationships().then(() => paintEditorHeaderMeta());
                }
            }),
        );
    }

    function dispose() {
        disposed = true;
        isOpenFlag = false;
        ++backfillToken;
        ++fullTextRunId;
        ++chatIndexToken;
        cleanupEntryDrag();
        debouncedSidebarSearch.cancel();
        debouncedEntrySearch.cancel();
        debouncedTokenRefresh.cancel();
        detachViewportListeners();
        if (hostDrawerObserver) {
            hostDrawerObserver.disconnect();
            hostDrawerObserver = null;
        }
        for (const unsub of unsubscribers.splice(0)) {
            try { unsub(); } catch { /* ignore */ }
        }
        disposeAllDialogs();
        if (rootEl) {
            rootEl.remove();
            rootEl = null;
        }
        onOpenChange?.(false);
    }

    bindExternalSyncEvents();

    return {
        open,
        close,
        isOpen: () => isOpenFlag,
        isDirty,
        selectWorld,
        saveCurrentWorld,
        dispose,
    };
}
