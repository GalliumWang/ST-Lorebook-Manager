// Lorebook folder & tag organization store.
// Losslessly compatible with `/user/files/_cl_lorebook_folders.json` (v2 Schema).

import { generateId, utf8ToBase64 } from './utils.js';

export const FOLDERS_FILE_NAME = '_cl_lorebook_folders.json';
const RESERVED_FOLDER_NAMES = new Set(['uncategorized', '未分类']);

export function emptyFolderData() {
    return {
        version: 2,
        folders: [],
        assignments: Object.create(null),
        tags: Object.create(null),
        uncategorizedCollapsed: false,
    };
}

export function normalizeFolderData(raw) {
    if (
        !raw ||
        ![1, 2].includes(raw.version) ||
        !Array.isArray(raw.folders) ||
        !raw.assignments ||
        typeof raw.assignments !== 'object' ||
        Array.isArray(raw.assignments) ||
        (raw.tags !== undefined && (!raw.tags || typeof raw.tags !== 'object' || Array.isArray(raw.tags)))
    ) {
        throw new Error('不支持或已损坏的世界书文件夹分类数据');
    }

    const result = emptyFolderData();
    const ids = new Set();

    for (const folder of raw.folders) {
        if (
            !folder ||
            typeof folder.id !== 'string' ||
            !/^[\w-]{1,80}$/.test(folder.id) ||
            ids.has(folder.id) ||
            typeof folder.name !== 'string' ||
            !folder.name.trim()
        ) {
            continue;
        }
        ids.add(folder.id);
        result.folders.push({
            id: folder.id,
            name: folder.name.trim().slice(0, 80),
            collapsed: Boolean(folder.collapsed),
        });
    }

    for (const [world, id] of Object.entries(raw.assignments)) {
        if (world && ids.has(id)) {
            result.assignments[world] = id;
        }
    }

    for (const [world, tags] of Object.entries(raw.tags || {})) {
        if (!world) continue;
        if (!Array.isArray(tags)) {
            throw new Error('无效的世界书标签格式');
        }
        const seen = new Set();
        const clean = tags
            .filter(tag => typeof tag === 'string')
            .map(tag => tag.trim())
            .filter(tag => {
                const key = tag.toLowerCase();
                if (!tag || tag.length > 80 || seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        if (clean.length) {
            result.tags[world] = clean;
        }
    }

    result.uncategorizedCollapsed = Boolean(raw.uncategorizedCollapsed);
    return result;
}

function validFolderName(next, value, exceptId = '') {
    const name = String(value ?? '').trim();
    if (!name || name.length > 80) {
        throw new Error('文件夹名称长度需在 1 到 80 个字符之间');
    }
    if (RESERVED_FOLDER_NAMES.has(name.toLowerCase())) {
        throw new Error('“未分类”为系统保留分组名称');
    }
    if (next.folders.some(f => f.id !== exceptId && f.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('已存在同名文件夹');
    }
    return name;
}

/**
 * Creates an isolated FolderStore instance (injectable for tests and runtime).
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.readRemote - Reads JSON from `user/files/_cl_lorebook_folders.json` (returns null on 404).
 * @param {(jsonString: string) => Promise<void>} deps.writeRemote - Uploads JSON string to `api/files/upload`.
 * @param {object} [deps.cryptoObj] - Optional `crypto` provider for ID generation.
 */
export function createFolderStore({ readRemote, writeRemote, cryptoObj = globalThis.crypto } = {}) {
    let data = null;
    let loading = null;
    let writes = Promise.resolve();

    async function load({ force = false } = {}) {
        if (force) {
            // Wait for any pending local writes to flush before re-pulling from server
            await writes.catch(() => {});
        } else if (data) {
            return data;
        }

        if (!loading) {
            loading = (async () => {
                const raw = await readRemote();
                data = raw === null ? emptyFolderData() : normalizeFolderData(raw);
                return data;
            })().finally(() => {
                loading = null;
            });
        }
        return loading;
    }

    function change(edit) {
        const operation = writes.then(async () => {
            if (!data) await load();
            const next = normalizeFolderData(data);
            const result = edit(next);
            if (result === false) return false;
            await writeRemote(JSON.stringify(next));
            data = next;
            return result;
        });
        writes = operation.catch(() => {});
        return operation;
    }

    function isReady() {
        return Boolean(data);
    }

    function getFolders() {
        return (data?.folders || []).map(f => ({ ...f }));
    }

    function folderFor(world) {
        if (!data || !world) return '';
        return Object.hasOwn(data.assignments, world) ? data.assignments[world] : '';
    }

    function isCollapsed(id) {
        if (!data) return false;
        if (!id) return Boolean(data.uncategorizedCollapsed);
        return Boolean(data.folders.find(f => f.id === id)?.collapsed);
    }

    function getTags(world) {
        if (!data || !world || !Object.hasOwn(data.tags, world)) return [];
        return [...data.tags[world]];
    }

    function createFolder(value) {
        return change(next => {
            const name = validFolderName(next, value);
            const id = generateId(cryptoObj);
            next.folders.push({ id, name, collapsed: false });
            return id;
        });
    }

    function renameFolder(id, value) {
        return change(next => {
            const folder = next.folders.find(f => f.id === id);
            if (!folder) throw new Error('目标文件夹已不存在');
            folder.name = validFolderName(next, value, id);
            return true;
        });
    }

    function deleteFolder(id) {
        return change(next => {
            if (!id || !next.folders.some(f => f.id === id)) {
                throw new Error('目标文件夹已不存在');
            }
            next.folders = next.folders.filter(f => f.id !== id);
            for (const [world, assigned] of Object.entries(next.assignments)) {
                if (assigned === id) delete next.assignments[world];
            }
            next.uncategorizedCollapsed = false;
            return true;
        });
    }

    function moveWorld(world, id) {
        return change(next => {
            if (!world) throw new Error('世界书名称无效');
            if (id && !next.folders.some(f => f.id === id)) {
                throw new Error('目标文件夹已不存在');
            }
            if (id) {
                next.assignments[world] = id;
                next.folders.find(f => f.id === id).collapsed = false;
            } else {
                delete next.assignments[world];
                next.uncategorizedCollapsed = false;
            }
            return true;
        });
    }

    function moveWorlds(worlds, id = '', { createFolderName = '' } = {}) {
        return change(next => {
            const list = [...new Set((Array.isArray(worlds) ? worlds : []).filter(w => typeof w === 'string' && w))];
            if (!list.length) return false;
            let targetId = id || '';
            let createdName = '';
            if (createFolderName) {
                createdName = validFolderName(next, createFolderName);
                targetId = generateId(cryptoObj);
                next.folders.push({ id: targetId, name: createdName, collapsed: false });
            } else if (targetId && !next.folders.some(f => f.id === targetId)) {
                throw new Error('目标文件夹已不存在');
            }
            if (targetId) {
                for (const world of list) {
                    next.assignments[world] = targetId;
                }
                next.folders.find(f => f.id === targetId).collapsed = false;
            } else {
                for (const world of list) {
                    delete next.assignments[world];
                }
                next.uncategorizedCollapsed = false;
            }
            const targetFolder = targetId ? next.folders.find(f => f.id === targetId) : null;
            return {
                folderId: targetId,
                folderName: targetFolder ? targetFolder.name : '未分类',
                count: list.length,
                created: Boolean(createdName),
            };
        });
    }

    /**
     * Optimistically toggles folder collapse state in memory immediately so UI repaints in 0ms,
     * then persists asynchronously through the serialized write queue.
     */
    function toggleFolder(id, onRollback) {
        if (!data) return Promise.resolve(false);
        let desiredCollapsed;
        if (!id) {
            desiredCollapsed = !data.uncategorizedCollapsed;
            data.uncategorizedCollapsed = desiredCollapsed;
        } else {
            const folder = data.folders.find(f => f.id === id);
            if (!folder) return Promise.reject(new Error('目标文件夹已不存在'));
            desiredCollapsed = !folder.collapsed;
            folder.collapsed = desiredCollapsed;
        }

        const op = writes.then(async () => {
            const next = normalizeFolderData(data);
            if (!id) {
                next.uncategorizedCollapsed = desiredCollapsed;
            } else {
                const target = next.folders.find(f => f.id === id);
                if (!target) throw new Error('目标文件夹已不存在');
                target.collapsed = desiredCollapsed;
            }
            await writeRemote(JSON.stringify(next));
            data = next;
            return desiredCollapsed;
        }).catch(err => {
            // Rollback optimistic change if no subsequent toggle changed it again
            if (data) {
                if (!id && data.uncategorizedCollapsed === desiredCollapsed) {
                    data.uncategorizedCollapsed = !desiredCollapsed;
                } else if (id) {
                    const folder = data.folders.find(f => f.id === id);
                    if (folder && folder.collapsed === desiredCollapsed) {
                        folder.collapsed = !desiredCollapsed;
                    }
                }
            }
            onRollback?.(err);
            throw err;
        });

        writes = op.catch(() => {});
        return op;
    }

    function expandFolder(id) {
        if (!data || !isCollapsed(id)) return Promise.resolve(false);
        return toggleFolder(id);
    }

    function renameWorld(oldName, newName) {
        return change(next => {
            const hasAssign = Object.hasOwn(next.assignments, oldName);
            const hasTags = Object.hasOwn(next.tags, oldName);
            if (!oldName || !newName || oldName === newName || (!hasAssign && !hasTags)) {
                return false;
            }
            if (hasAssign) next.assignments[newName] = next.assignments[oldName];
            if (hasTags) next.tags[newName] = next.tags[oldName];
            delete next.assignments[oldName];
            delete next.tags[oldName];
            return true;
        });
    }

    function removeWorld(world) {
        return change(next => {
            const hasAssign = Object.hasOwn(next.assignments, world);
            const hasTags = Object.hasOwn(next.tags, world);
            if (!hasAssign && !hasTags) return false;
            delete next.assignments[world];
            delete next.tags[world];
            return true;
        });
    }

    function setTags(world, values) {
        return change(next => {
            if (!Array.isArray(values)) throw new Error('无效的世界书标签列表');
            const known = new Map();
            for (const tag of Object.values(next.tags).flat()) {
                const lower = tag.toLowerCase();
                if (!known.has(lower)) known.set(lower, tag);
            }
            const seen = new Set();
            const tags = [];
            for (const value of values) {
                const tag = typeof value === 'string' ? value.trim() : '';
                if (!tag || tag.length > 80) {
                    throw new Error('单个标签长度需在 1 到 80 个字符之间');
                }
                const key = tag.toLowerCase();
                if (!seen.has(key)) {
                    tags.push(known.get(key) || tag);
                    seen.add(key);
                }
            }
            if (tags.length) next.tags[world] = tags;
            else delete next.tags[world];
            return true;
        });
    }

    function pruneOrphans(existingWorldNames) {
        const validSet = new Set(existingWorldNames || []);
        return change(next => {
            let removed = 0;
            for (const world of Object.keys(next.assignments)) {
                if (!validSet.has(world)) {
                    delete next.assignments[world];
                    removed++;
                }
            }
            for (const world of Object.keys(next.tags)) {
                if (!validSet.has(world)) {
                    delete next.tags[world];
                    removed++;
                }
            }
            return removed > 0 ? removed : false;
        });
    }

    function exportSnapshot() {
        return data ? normalizeFolderData(data) : emptyFolderData();
    }

    return {
        load,
        isReady,
        getFolders,
        folderFor,
        isCollapsed,
        getTags,
        createFolder,
        renameFolder,
        deleteFolder,
        moveWorld,
        moveWorlds,
        toggleFolder,
        expandFolder,
        renameWorld,
        removeWorld,
        setTags,
        pruneOrphans,
        exportSnapshot,
    };
}

/**
 * Helper to create a FolderStore wired to an Adapter's `fetchApi` / `fetchRaw`.
 */
export function createAdapterFolderStore(adapter, cryptoObj) {
    return createFolderStore({
        cryptoObj,
        async readRemote() {
            const resp = await adapter.fetchRaw(`user/files/${FOLDERS_FILE_NAME}`, {
                method: 'GET',
                cache: 'no-store',
            });
            if (resp.status === 404) return null;
            if (!resp.ok) throw new Error(`读取文件夹配置失败 (HTTP ${resp.status})`);
            const text = await resp.text();
            if (!text || !text.trim()) return null;
            return JSON.parse(text);
        },
        async writeRemote(jsonStr) {
            const resp = await adapter.apiPost('api/files/upload', {
                name: FOLDERS_FILE_NAME,
                data: utf8ToBase64(jsonStr),
            });
            if (!resp.ok) {
                throw new Error(`保存文件夹与标签配置失败 (HTTP ${resp.status})`);
            }
        },
    });
}
