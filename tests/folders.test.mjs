import test from 'node:test';
import assert from 'node:assert/strict';

import {
    FOLDERS_FILE_NAME,
    createAdapterFolderStore,
    createFolderStore,
    normalizeFolderData,
} from '../src/folders.js';

test('folders: normalizeFolderData losslessly upgrades v1 & preserves v2 _cl_lorebook_folders.json', () => {
    const v2Raw = {
        version: 2,
        folders: [
            { id: 'fld-1', name: '核心世界观', collapsed: true },
            { id: 'fld-2', name: '跑团模组', collapsed: false },
        ],
        assignments: {
            'EldenRing': 'fld-1',
            'OrphanFolderBook': 'non-existent-id',
        },
        tags: {
            'EldenRing': ['奇幻', '魂系', '奇幻'],
        },
        uncategorizedCollapsed: true,
    };

    const norm = normalizeFolderData(v2Raw);
    assert.equal(norm.version, 2);
    assert.equal(norm.folders.length, 2);
    assert.equal(norm.assignments['EldenRing'], 'fld-1');
    assert.equal(norm.assignments['OrphanFolderBook'], undefined);
    assert.deepEqual(norm.tags['EldenRing'], ['奇幻', '魂系']);
    assert.equal(norm.uncategorizedCollapsed, true);
    assert.equal(Object.getPrototypeOf(norm.assignments), null);
    assert.equal(Object.getPrototypeOf(norm.tags), null);
});

test('folders: optimistic 0ms toggleFolder + rollback on write failure + multi-device force reload', async () => {
    let serverSnapshot = {
        version: 2,
        folders: [{ id: 'f1', name: 'Folder A', collapsed: false }],
        assignments: { Book1: 'f1' },
        tags: {},
        uncategorizedCollapsed: false,
    };
    let shouldFailWrite = false;

    const store = createFolderStore({
        cryptoObj: {
            // Simulate non-HTTPS LAN browser without crypto.randomUUID
            getRandomValues(buf) {
                for (let i = 0; i < buf.length; i++) buf[i] = (i + 11) & 0xff;
                return buf;
            },
        },
        async readRemote() {
            return structuredClone(serverSnapshot);
        },
        async writeRemote(jsonStr) {
            await new Promise(r => setTimeout(r, 15));
            if (shouldFailWrite) throw new Error('Network 500');
            serverSnapshot = JSON.parse(jsonStr);
        },
    });

    await store.load();
    assert.equal(store.isCollapsed('f1'), false);

    // 0ms optimistic toggle check BEFORE awaiting persistence!
    const togglePromise = store.toggleFolder('f1');
    assert.equal(store.isCollapsed('f1'), true, 'UI state must update synchronously in 0ms');
    await togglePromise;
    assert.equal(serverSnapshot.folders[0].collapsed, true);

    // Failure rollback check
    shouldFailWrite = true;
    let rolledBackCalled = false;
    const failPromise = store.toggleFolder('f1', () => {
        rolledBackCalled = true;
    });
    assert.equal(store.isCollapsed('f1'), false, 'Optimistically flipped to false');
    await assert.rejects(failPromise, /Network 500/);
    assert.equal(rolledBackCalled, true);
    assert.equal(store.isCollapsed('f1'), true, 'Rolled back to true after upload failure');

    // Multi-device sync: another device updates serverSnapshot directly; load({ force: true }) picks it up!
    shouldFailWrite = false;
    serverSnapshot.folders.push({ id: 'f_mobile', name: '手机端新增分组', collapsed: false });
    serverSnapshot.tags['Book1'] = ['跨端标签'];

    await store.load({ force: false });
    assert.equal(store.getFolders().length, 1, 'Cached load keeps old memory');

    await store.load({ force: true });
    assert.equal(store.getFolders().length, 2, 'Force load refreshes from server');
    assert.deepEqual(store.getTags('Book1'), ['跨端标签']);

    // Create folder on non-HTTPS LAN crypto, move, tag canonicalization, renameWorld, removeWorld
    const newId = await store.createFolder('新分组');
    assert.match(newId, /^[\w-]{1,80}$/);
    await store.moveWorld('__proto__', newId);
    assert.equal(store.folderFor('__proto__'), newId);

    await store.setTags('Book2', ['跨端标签', 'RPG']);
    assert.deepEqual(store.getTags('Book2'), ['跨端标签', 'RPG']);

    await store.renameWorld('Book2', 'Book2_Renamed');
    assert.deepEqual(store.getTags('Book2'), []);
    assert.deepEqual(store.getTags('Book2_Renamed'), ['跨端标签', 'RPG']);

    await store.removeWorld('Book2_Renamed');
    assert.deepEqual(store.getTags('Book2_Renamed'), []);
});

test('folders: createAdapterFolderStore reads 404 as empty v2 and uploads base64 to api/files/upload', async () => {
    let uploadedPayload = null;
    const fakeAdapter = {
        async fetchRaw(url) {
            assert.equal(url, `user/files/${FOLDERS_FILE_NAME}`);
            return { status: 404, ok: false };
        },
        async apiPost(url, body) {
            assert.equal(url, 'api/files/upload');
            uploadedPayload = body;
            return { ok: true, status: 200 };
        },
    };

    const store = createAdapterFolderStore(fakeAdapter);
    await store.load({ force: true });
    assert.equal(store.isReady(), true);
    assert.deepEqual(store.getFolders(), []);

    await store.createFolder('测试分类');
    assert.equal(uploadedPayload.name, FOLDERS_FILE_NAME);
    const savedJson = JSON.parse(Buffer.from(uploadedPayload.data, 'base64').toString('utf8'));
    assert.equal(savedJson.version, 2);
    assert.equal(savedJson.folders[0].name, '测试分类');
});

test('folders: moveWorlds atomically moves multiple worlds (existing folder, new folder, and uncategorized) in a single write', async () => {
    let serverSnapshot = {
        version: 2,
        folders: [{ id: 'f1', name: '既有分组', collapsed: true }],
        assignments: { BookA: 'f1' },
        tags: {},
        uncategorizedCollapsed: true,
    };
    let writeCount = 0;

    const store = createFolderStore({
        async readRemote() {
            return structuredClone(serverSnapshot);
        },
        async writeRemote(jsonStr) {
            writeCount++;
            serverSnapshot = JSON.parse(jsonStr);
        },
    });

    await store.load();

    // 1. Atomic create-new-folder + move 3 worlds (with duplicate name deduplication) in ONE write
    const createdRes = await store.moveWorlds(['乃琳_1', '乃琳_2', '乃琳_1', '乃琳_16'], '', {
        createFolderName: '乃琳合集',
    });
    assert.equal(writeCount, 1, 'Creating folder and moving 3 worlds takes exactly 1 remote write');
    assert.equal(createdRes.created, true);
    assert.equal(createdRes.count, 3);
    assert.equal(createdRes.folderName, '乃琳合集');
    assert.equal(store.folderFor('乃琳_1'), createdRes.folderId);
    assert.equal(store.folderFor('乃琳_2'), createdRes.folderId);
    assert.equal(store.folderFor('乃琳_16'), createdRes.folderId);
    assert.equal(store.isCollapsed(createdRes.folderId), false);

    // 2. Duplicate / reserved folder name validation rejects without writing
    await assert.rejects(
        store.moveWorlds(['乃琳_1'], '', { createFolderName: '乃琳合集' }),
        /已存在同名文件夹/,
    );
    await assert.rejects(
        store.moveWorlds(['乃琳_1'], '', { createFolderName: '未分类' }),
        /系统保留/,
    );
    assert.equal(writeCount, 1);

    // 3. Batch move to existing collapsed folder expands it
    const existRes = await store.moveWorlds(['乃琳_1', '乃琳_2'], 'f1');
    assert.equal(writeCount, 2);
    assert.equal(existRes.created, false);
    assert.equal(existRes.folderId, 'f1');
    assert.equal(store.folderFor('乃琳_1'), 'f1');
    assert.equal(store.folderFor('乃琳_2'), 'f1');
    assert.equal(store.isCollapsed('f1'), false);

    // 4. Batch move back to uncategorized ('') removes assignments and expands uncategorized
    const uncatRes = await store.moveWorlds(['BookA', '乃琳_1'], '');
    assert.equal(writeCount, 3);
    assert.equal(uncatRes.folderId, '');
    assert.equal(uncatRes.folderName, '未分类');
    assert.equal(store.folderFor('BookA'), '');
    assert.equal(store.folderFor('乃琳_1'), '');
    assert.equal(store.isCollapsed(''), false);
});
