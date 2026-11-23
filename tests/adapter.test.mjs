import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapter, syncWorldInfoCache } from '../src/adapter.js';
import { newEntry } from '../src/schema.js';

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

test('adapter: syncWorldInfoCache handles both Map and plain Object caches + in-place reference update', () => {
    const mapCache = new Map();
    const heldReference = { entries: { '0': { comment: 'Old' } } };
    mapCache.set('BookA', heldReference);

    syncWorldInfoCache({ worldInfoCache: mapCache }, 'BookA', {
        name: 'BookA',
        entries: { '0': { comment: 'Fresh' } },
    });

    assert.equal(mapCache.get('BookA').entries['0'].comment, 'Fresh');
    assert.equal(heldReference.entries['0'].comment, 'Fresh', 'Held closure reference updated in place');

    syncWorldInfoCache({ worldInfoCache: mapCache }, 'BookA', null);
    assert.equal(mapCache.has('BookA'), false);

    // Plain object cache compatibility
    const objCache = { BookB: { entries: {} } };
    syncWorldInfoCache({ worldInfoCache: objCache }, 'BookB', { entries: { '1': { comment: 'ObjFresh' } } });
    assert.equal(objCache.BookB.entries['1'].comment, 'ObjFresh');
    syncWorldInfoCache({ worldInfoCache: objCache }, 'BookB', null);
    assert.equal('BookB' in objCache, false);
});

test('adapter: save, create, rename & delete sync worldInfoCache, updateWorldInfoList, WORLDINFO_UPDATED, Global, Persona, and charLore', async () => {
    const worldInfoCache = new Map();
    const selected_world_info = ['OldBook'];
    const world_info = {
        globalSelect: ['OldBook'],
        charLore: [{ name: 'Alice', extraBooks: ['OldBook', 'OtherBook'] }],
    };
    let updateListCalls = 0;

    const fakeWorldModule = {
        worldInfoCache,
        selected_world_info,
        world_info,
        world_names: ['OldBook', 'OtherBook'],
        async updateWorldInfoList() {
            updateListCalls++;
        },
    };

    const emittedEvents = [];
    let settingsSavedCount = 0;
    const diskWorlds = new Map([
        ['OldBook', { name: 'OldBook', entries: { '0': { ...newEntry(0), comment: 'Lore0' } } }],
        ['OtherBook', { name: 'OtherBook', entries: {} }],
    ]);

    const fakeContext = {
        characterId: 0,
        chatId: 'Alice - ActiveChat',
        characters: [
            {
                avatar: 'Alice.png',
                name: 'Alice',
                shallow: true,
                data: { extensions: { world: 'OldBook' } },
            },
        ],
        powerUserSettings: {
            personas: { 'user1.png': '旅行者' },
            persona_descriptions: { 'user1.png': { lorebook: 'OldBook' } },
            persona_description_lorebook: 'OldBook',
        },
        groups: [{ name: '圆桌跑团群', chat_metadata: { world_info: 'OtherBook' } }],
        extensionSettings: {},
        eventTypes: {
            WORLDINFO_UPDATED: 'worldinfo_updated',
            CHARACTER_EDITED: 'character_edited',
        },
        eventSource: {
            emit(evt, ...args) {
                emittedEvents.push({ evt, args });
            },
            on() {},
        },
        saveSettingsDebounced() {
            settingsSavedCount++;
        },
        async unshallowCharacter(chid) {
            fakeContext.characters[Number(chid)].shallow = false;
        },
    };

    const select2Triggered = [];
    const fakeJQuery = (selector) => ({
        length: 1,
        val(v) {
            select2Triggered.push({ selector, val: v });
        },
        trigger(ev) {
            select2Triggered.push({ selector, trigger: ev });
        },
    });

    const storage = createMemoryStorage();
    const adapter = createAdapter({
        getContext: () => fakeContext,
        loadWorldModule: async () => fakeWorldModule,
        storage,
        jQueryRef: () => fakeJQuery,
        fetchImpl: async (url, opts = {}) => {
            const body = opts.body ? JSON.parse(opts.body) : {};
            if (url === 'api/worldinfo/list') {
                return { ok: true, json: async () => [...diskWorlds.keys()] };
            }
            if (url === 'api/worldinfo/get') {
                const d = diskWorlds.get(body.name);
                return d ? { ok: true, json: async () => structuredClone(d) } : { ok: false, status: 404 };
            }
            if (url === 'api/worldinfo/edit') {
                diskWorlds.set(body.name, structuredClone(body.data));
                return { ok: true, json: async () => ({ ok: true }) };
            }
            if (url === 'api/worldinfo/delete') {
                diskWorlds.delete(body.name);
                return { ok: true };
            }
            if (url === 'api/characters/merge-attributes') {
                return { ok: true };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        },
    });

    // Occupancy detection for Persona & Group
    const occ = adapter.getPersonaAndGroupOccupancy();
    assert.deepEqual(occ.personaMap.get('OldBook'), ['旅行者']);
    assert.deepEqual(occ.groupMap.get('OtherBook'), ['圆桌跑团群']);

    // Rename OldBook -> NewBook sweeps Global, Persona, charLore, worldInfoCache, updateWorldInfoList & emits WORLDINFO_UPDATED
    worldInfoCache.set('OldBook', { entries: {} });
    const ren = await adapter.renameWorld('OldBook', 'NewBook');
    assert.equal(ren.ok, true);
    assert.equal(ren.globalUpdated, true);
    assert.equal(ren.auxUpdated, 1);
    assert.equal(ren.personaUpdated, 2);
    assert.deepEqual(selected_world_info, ['NewBook']);
    assert.deepEqual(world_info.charLore[0].extraBooks, ['NewBook', 'OtherBook']);
    assert.equal(fakeContext.powerUserSettings.persona_description_lorebook, 'NewBook');
    assert.equal(fakeContext.powerUserSettings.persona_descriptions['user1.png'].lorebook, 'NewBook');
    assert.equal(worldInfoCache.has('OldBook'), false);
    assert.equal(worldInfoCache.has('NewBook'), true);
    assert.equal(adapter.getCachedEntryCount('NewBook'), 1);
    assert.ok(updateListCalls >= 1);
    assert.ok(select2Triggered.some(x => x.selector === '#character_extra_world'));
    assert.ok(emittedEvents.some(e => e.evt === 'worldinfo_updated' && e.args[0] === 'NewBook'));
    assert.ok(settingsSavedCount >= 1);

    // Primary world link calls unshallowCharacter first when character is shallow
    assert.equal(fakeContext.characters[0].shallow, true);
    const linked = await adapter.setCharacterPrimaryWorld('Alice.png', 'NewBook');
    assert.equal(linked, true);
    assert.equal(fakeContext.characters[0].shallow, false, 'Shallow character hydrated before merge-attributes');
    assert.equal(fakeContext.characters[0].data.extensions.world, 'NewBook');

    // Delete NewBook sweeps Global, Persona, charLore & cache
    const del = await adapter.deleteWorld('NewBook');
    assert.equal(del.ok, true);
    assert.deepEqual(selected_world_info, []);
    assert.deepEqual(world_info.charLore[0].extraBooks, ['OtherBook']);
    assert.equal(fakeContext.powerUserSettings.persona_description_lorebook, '');
    assert.equal(worldInfoCache.has('NewBook'), false);
    assert.equal(adapter.getCachedEntryCount('NewBook'), null);
});

test('adapter: setChatBoundWorld locks active open chat & guards against concurrent chat edits', async () => {
    let readCounter = 0;
    let simulateConcurrentAppend = false;
    let savedMessages = null;

    const fakeContext = {
        characterId: 0,
        chatId: 'Alice - ActiveChat',
        characters: [{ avatar: 'Alice.png', name: 'Alice' }],
        async getTokenCountAsync(str) {
            return str.length * 2;
        },
    };

    const adapter = createAdapter({
        getContext: () => fakeContext,
        loadWorldModule: async () => ({ worldInfoCache: new Map() }),
        storage: createMemoryStorage(),
        fetchImpl: async (url, opts = {}) => {
            const body = JSON.parse(opts.body || '{}');
            if (url === 'api/chats/get') {
                readCounter++;
                const msgs = [
                    { user_name: 'User', chat_metadata: {} },
                    { mes: 'Hello there', send_date: '2026-01-01' },
                ];
                if (simulateConcurrentAppend && readCounter % 2 === 0) {
                    msgs.push({ mes: 'New streaming reply!', send_date: '2026-01-02' });
                }
                return { ok: true, json: async () => msgs };
            }
            if (url === 'api/chats/save') {
                savedMessages = body.chat;
                return { ok: true };
            }
            throw new Error(`Unexpected: ${url}`);
        },
    });

    // 1. Currently open chat in SillyTavern is refused immediately
    const lockedRes = await adapter.setChatBoundWorld(
        { avatar: 'Alice.png', name: 'Alice' },
        'Alice - ActiveChat.jsonl',
        'MyLore',
    );
    assert.deepEqual(lockedRes, { ok: false, reason: 'open_in_st' });

    // 2. Concurrent message append between read & pre-save re-read aborts cleanly
    simulateConcurrentAppend = true;
    const raceRes = await adapter.setChatBoundWorld(
        { avatar: 'Alice.png', name: 'Alice' },
        'Alice - ArchivedChat',
        'MyLore',
    );
    assert.deepEqual(raceRes, { ok: false, reason: 'concurrent_change' });
    assert.equal(savedMessages, null);

    // 3. Clean inactive chat binds & saves properly
    simulateConcurrentAppend = false;
    const okRes = await adapter.setChatBoundWorld(
        { avatar: 'Alice.png', name: 'Alice' },
        'Alice - ArchivedChat',
        'MyLore',
    );
    assert.equal(okRes.ok, true);
    assert.equal(savedMessages[0].chat_metadata.world_info, 'MyLore');

    // 4. Async token counter uses context.getTokenCountAsync with LRU memo
    assert.equal(await adapter.countTokens('abcd'), 8);
    assert.equal(await adapter.countTokens(''), 0);
});

test('adapter: custom order bidirectional sync refreshes open ST World Editor, reads live native debounce state & isolates entrySort setting', async () => {
    const worldInfoCache = new Map();
    const showEditorCalls = [];
    const diskWorlds = new Map([
        [
            'SyncBook',
            {
                name: 'SyncBook',
                entries: {
                    '0': { ...newEntry(0, 0), comment: 'First' },
                    '1': { ...newEntry(1, 1), comment: 'Second' },
                },
            },
        ],
    ]);

    // Simulate ST native World Info cache holding freshly-dragged displayIndex before 1s disk debounce fires
    worldInfoCache.set('SyncBook', {
        name: 'SyncBook',
        entries: {
            '0': { ...newEntry(0, 1), comment: 'First' },
            '1': { ...newEntry(1, 0), comment: 'Second' },
        },
    });

    const fakeWorldModule = {
        worldInfoCache,
        async showWorldEditor(name) {
            showEditorCalls.push(name);
        },
    };

    const stAccountStorage = createMemoryStorage();
    stAccountStorage.setItem('world_info_sort_order', '0');

    const fakeContext = {
        accountStorage: stAccountStorage,
        extensionSettings: {},
        eventTypes: { WORLDINFO_UPDATED: 'worldinfo_updated' },
        eventSource: { emit() {}, on() {} },
        saveSettingsDebounced() {},
    };

    const fakeJQuery = (selector) => {
        if (selector === '#world_editor_select option:selected') {
            return {
                length: 1,
                val: () => '0',
                text: () => 'SyncBook',
            };
        }
        return { length: 0 };
    };

    const adapter = createAdapter({
        getContext: () => fakeContext,
        loadWorldModule: async () => fakeWorldModule,
        storage: stAccountStorage,
        jQueryRef: () => fakeJQuery,
        fetchImpl: async (url, opts = {}) => {
            const body = JSON.parse(opts.body || '{}');
            if (url === 'api/worldinfo/get') {
                return { ok: true, json: async () => structuredClone(diskWorlds.get(body.name)) };
            }
            if (url === 'api/worldinfo/edit') {
                diskWorlds.set(body.name, structuredClone(body.data));
                return { ok: true, json: async () => ({ ok: true }) };
            }
            throw new Error(`Unexpected URL: ${url}`);
        },
    });

    // Plan A: entrySort persists inside extensionSettings.st_lorebook_manager without touching ST's world_info_sort_order
    assert.equal(adapter.getSettings().entrySort, 'order');
    adapter.updateSettings({ entrySort: 'custom' });
    assert.equal(adapter.getSettings().entrySort, 'custom');
    assert.equal(stAccountStorage.getItem('world_info_sort_order'), '0');

    // Standard disk read keeps disk values; live native editor read overlays in-memory dragged displayIndex
    const standardRead = await adapter.getWorldData('SyncBook');
    assert.equal(standardRead.entries['0'].displayIndex, 0);
    const liveRead = await adapter.getWorldData('SyncBook', { preferLiveNativeEditor: true });
    assert.equal(liveRead.entries['0'].displayIndex, 1);
    assert.equal(liveRead.entries['1'].displayIndex, 0);

    // Saving SyncBook updates disk + worldInfoCache AND calls showWorldEditor('SyncBook') to repaint ST's open panel
    const reordered = {
        name: 'SyncBook',
        entries: {
            '0': { ...newEntry(0, 5), comment: 'First' },
            '1': { ...newEntry(1, 2), comment: 'Second' },
        },
    };
    const saved = await adapter.saveWorldData('SyncBook', reordered);
    assert.equal(saved, true);
    assert.deepEqual(showEditorCalls, ['SyncBook']);
    assert.equal(worldInfoCache.get('SyncBook').entries['0'].displayIndex, 5);
    assert.equal(diskWorlds.get('SyncBook').entries['1'].displayIndex, 2);
});
