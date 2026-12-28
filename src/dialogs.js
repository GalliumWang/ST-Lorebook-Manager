// Sub-modals, confirmations, toasts, binding pickers, and batch dialogs for ST-Lorebook-Manager.
// All modals use z-index: 3100, pointerdown+click backdrop guards, and scoped Escape handling
// (never dispatching synthetic Escape events to document).

import { compareNatural, esc, sanitizeWorldName } from './utils.js';
import { POSITION_OPTIONS, ROLE_OPTIONS } from './schema.js';

const activeClosers = new Set();
const toastTimers = new Set();
let toastContainer = null;

export function showToast(message, type = 'info', durationMs = 3600) {
    if (typeof document === 'undefined') return;
    if (!toastContainer || !toastContainer.isConnected) {
        toastContainer = document.createElement('div');
        toastContainer.id = 'slm-toast-stack';
        toastContainer.className = 'slm-toast-stack';
        document.body.appendChild(toastContainer);
    }

    const item = document.createElement('div');
    item.className = `slm-toast slm-toast-${type}`;
    item.setAttribute('role', 'status');

    const icon = document.createElement('i');
    icon.className = type === 'error'
        ? 'fa-solid fa-circle-xmark'
        : type === 'warning'
            ? 'fa-solid fa-triangle-exclamation'
            : type === 'success'
                ? 'fa-solid fa-circle-check'
                : 'fa-solid fa-circle-info';

    const text = document.createElement('span');
    text.textContent = String(message ?? '');

    item.append(icon, text);
    toastContainer.appendChild(item);

    const remove = () => {
        toastTimers.delete(outerTimer);
        item.classList.add('slm-toast-out');
        const innerTimer = setTimeout(() => {
            toastTimers.delete(innerTimer);
            item.remove();
        }, 180);
        toastTimers.add(innerTimer);
    };
    const outerTimer = setTimeout(remove, durationMs);
    toastTimers.add(outerTimer);
}

export function disposeAllDialogs() {
    for (const close of [...activeClosers]) {
        try { close(null); } catch { /* ignore */ }
    }
    activeClosers.clear();
    for (const t of toastTimers) {
        clearTimeout(t);
    }
    toastTimers.clear();
    if (toastContainer) {
        toastContainer.remove();
        toastContainer = null;
    }
}

export function hasOpenSubModal() {
    return activeClosers.size > 0;
}

/**
 * Opens an accessible modal dialog at z-index 3100.
 * Guarded against text-selection drag-out closing (`pointerdown` + `click` must both hit backdrop).
 */
export function openSubModal({ title, width = '520px', build }) {
    return new Promise(resolve => {
        const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
        const backdrop = document.createElement('div');
        backdrop.className = 'slm-modal-backdrop';
        backdrop.tabIndex = -1;

        const panel = document.createElement('div');
        panel.className = 'slm-modal-panel';
        panel.style.maxWidth = width;
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');

        const header = document.createElement('div');
        header.className = 'slm-modal-header';
        const titleEl = document.createElement('h3');
        titleEl.className = 'slm-modal-title';
        titleEl.textContent = title || '';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'slm-icon-btn';
        closeBtn.title = '关闭';
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        header.append(titleEl, closeBtn);

        const body = document.createElement('div');
        body.className = 'slm-modal-body';

        const footer = document.createElement('div');
        footer.className = 'slm-modal-footer';

        panel.append(header, body, footer);
        backdrop.appendChild(panel);

        let settled = false;
        const close = (result = null) => {
            if (settled) return;
            settled = true;
            activeClosers.delete(close);
            backdrop.remove();
            if (previousFocus && typeof previousFocus.focus === 'function' && previousFocus.isConnected) {
                try { previousFocus.focus(); } catch { /* ignore */ }
            }
            resolve(result);
        };

        activeClosers.add(close);
        closeBtn.addEventListener('click', () => close(null));

        let pointerDownOnBackdrop = false;
        backdrop.addEventListener('pointerdown', e => {
            pointerDownOnBackdrop = e.target === backdrop;
        });
        backdrop.addEventListener('click', e => {
            if (pointerDownOnBackdrop && e.target === backdrop) {
                close(null);
            }
            pointerDownOnBackdrop = false;
        });

        backdrop.addEventListener('keydown', e => {
            if (e.key === 'Escape' && !e.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                close(null);
            }
        });

        document.body.appendChild(backdrop);
        build({ body, footer, close, panel, titleEl });
    });
}

/**
 * Plain-text confirmation dialog (zero HTML double-escaping).
 */
export function confirmDialog({
    title = '请确认',
    message = '',
    confirmLabel = '确定',
    cancelLabel = '取消',
    danger = false,
} = {}) {
    return openSubModal({
        title,
        width: '440px',
        build({ body, footer, close }) {
            const p = document.createElement('p');
            p.className = 'slm-modal-message';
            p.textContent = String(message ?? '');
            body.appendChild(p);

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = cancelLabel;
            cancelBtn.addEventListener('click', () => close(false));

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = `slm-btn ${danger ? 'slm-btn-danger' : 'slm-btn-primary'}`;
            okBtn.textContent = confirmLabel;
            okBtn.addEventListener('click', () => close(true));

            footer.append(cancelBtn, okBtn);
            requestAnimationFrame(() => okBtn.focus());
        },
    }).then(res => res === true);
}

/**
 * Multi-choice dialog returning the chosen choice `id` or `null` when cancelled.
 */
export function choiceDialog({
    title = '请选择操作',
    message = '',
    choices = [],
    cancelLabel = '取消',
} = {}) {
    return openSubModal({
        title,
        width: '480px',
        build({ body, footer, close }) {
            const p = document.createElement('p');
            p.className = 'slm-modal-message';
            p.textContent = String(message ?? '');
            body.appendChild(p);

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = cancelLabel;
            cancelBtn.addEventListener('click', () => close(null));
            footer.appendChild(cancelBtn);

            let firstPrimary = null;
            for (const ch of choices) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `slm-btn ${ch.danger ? 'slm-btn-danger' : ch.primary ? 'slm-btn-primary' : 'slm-btn-secondary'}`;
                btn.textContent = ch.label;
                btn.addEventListener('click', () => close(ch.id));
                footer.appendChild(btn);
                if (!firstPrimary && ch.primary) firstPrimary = btn;
            }
            requestAnimationFrame(() => (firstPrimary || cancelBtn).focus());
        },
    });
}

/**
 * Single-input prompt modal with inline validation.
 */
export function promptDialog({
    title = '输入名称',
    label = '名称',
    hint = '',
    initialValue = '',
    placeholder = '',
    maxLength = 80,
    confirmLabel = '确定',
    validate = null,
} = {}) {
    return openSubModal({
        title,
        width: '440px',
        build({ body, footer, close }) {
            const form = document.createElement('form');
            form.className = 'slm-form-stack';

            const lbl = document.createElement('label');
            lbl.className = 'slm-field-label';
            lbl.textContent = label;

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'slm-input';
            input.value = initialValue;
            input.placeholder = placeholder;
            input.maxLength = maxLength;
            input.autocomplete = 'off';

            const errEl = document.createElement('div');
            errEl.className = 'slm-form-error slm-hidden';

            form.append(lbl, input);
            if (hint) {
                const hintEl = document.createElement('div');
                hintEl.className = 'slm-field-hint';
                hintEl.textContent = hint;
                form.appendChild(hintEl);
            }
            form.appendChild(errEl);
            body.appendChild(form);

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => close(null));

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'slm-btn slm-btn-primary';
            okBtn.textContent = confirmLabel;

            const submit = () => {
                const val = input.value.trim();
                if (validate) {
                    const errMsg = validate(val);
                    if (errMsg) {
                        errEl.textContent = errMsg;
                        errEl.classList.remove('slm-hidden');
                        input.focus();
                        return;
                    }
                }
                close(val);
            };

            form.addEventListener('submit', e => {
                e.preventDefault();
                submit();
            });
            okBtn.addEventListener('click', submit);

            footer.append(cancelBtn, okBtn);
            requestAnimationFrame(() => {
                input.focus();
                input.select();
            });
        },
    });
}

/**
 * Folder move dialog for one or multiple lorebooks (supports creating a new folder inline).
 * Returns `{ folderId, createFolderName }` or `null` if cancelled.
 */
export function moveWorldFolderDialog({ worldName = '', worldNames = null, folders = [], currentFolderId = '' }) {
    const isBatch = Array.isArray(worldNames);
    const count = isBatch ? worldNames.length : 1;
    const CREATE_NEW_VAL = '__slm_create_new_folder__';
    const reserved = new Set(['uncategorized', '未分类']);

    return openSubModal({
        title: isBatch ? `批量移动 ${count} 本世界书至文件夹` : '移动世界书至文件夹',
        width: '460px',
        build({ body, footer, close }) {
            const desc = document.createElement('p');
            desc.className = 'slm-field-hint';
            desc.textContent = isBatch
                ? `选择将已选的 ${count} 本世界书移入的文件夹（仅影响分类展示，不改变世界书绑定关系）：`
                : `选择“${worldName}”所属的文件夹（仅影响分类展示，不改变世界书绑定关系）：`;

            const select = document.createElement('select');
            select.className = 'slm-select';
            select.id = 'slm-move-folder-select';

            const uncatOpt = document.createElement('option');
            uncatOpt.value = '';
            uncatOpt.textContent = '未分类 (Uncategorized)';
            select.appendChild(uncatOpt);

            for (const f of folders) {
                const opt = document.createElement('option');
                opt.value = f.id;
                opt.textContent = f.name;
                select.appendChild(opt);
            }

            const newOpt = document.createElement('option');
            newOpt.value = CREATE_NEW_VAL;
            newOpt.textContent = '+ 新建文件夹并移入…';
            select.appendChild(newOpt);

            select.value = currentFolderId || '';

            const newWrap = document.createElement('div');
            newWrap.className = 'slm-field-group slm-hidden';

            const newLabel = document.createElement('label');
            newLabel.className = 'slm-field-label';
            newLabel.textContent = '新文件夹名称';

            const newInput = document.createElement('input');
            newInput.type = 'text';
            newInput.id = 'slm-move-new-folder-input';
            newInput.className = 'slm-input';
            newInput.maxLength = 80;
            newInput.placeholder = '例如：乃琳世界书、常用设定…';
            newInput.autocomplete = 'off';

            const errEl = document.createElement('div');
            errEl.className = 'slm-field-error slm-hidden';

            newWrap.append(newLabel, newInput, errEl);

            const syncNewVisibility = () => {
                const isNew = select.value === CREATE_NEW_VAL;
                newWrap.classList.toggle('slm-hidden', !isNew);
                errEl.classList.add('slm-hidden');
                if (isNew) {
                    requestAnimationFrame(() => newInput.focus());
                }
            };
            select.addEventListener('change', syncNewVisibility);

            body.append(desc, select, newWrap);

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => close(null));

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'slm-btn slm-btn-primary';
            okBtn.textContent = isBatch ? `移动 ${count} 本` : '移动';

            const submit = () => {
                if (select.value === CREATE_NEW_VAL) {
                    const name = newInput.value.trim();
                    let errMsg = '';
                    if (!name) errMsg = '文件夹名称不能为空';
                    else if (name.length > 80) errMsg = '文件夹名称不能超过 80 个字符';
                    else if (reserved.has(name.toLowerCase())) errMsg = '“未分类”为系统保留名称';
                    else if (folders.some(f => f.name.toLowerCase() === name.toLowerCase())) errMsg = '已存在同名文件夹';

                    if (errMsg) {
                        errEl.textContent = errMsg;
                        errEl.classList.remove('slm-hidden');
                        newInput.focus();
                        return;
                    }
                    close({ folderId: '', createFolderName: name });
                    return;
                }
                close({ folderId: select.value, createFolderName: '' });
            };

            okBtn.addEventListener('click', submit);
            newInput.addEventListener('keydown', e => {
                if (e.key === 'Enter' && !e.isComposing) {
                    e.preventDefault();
                    submit();
                }
            });

            footer.append(cancelBtn, okBtn);
            requestAnimationFrame(() => select.focus());
        },
    });
}

/**
 * Tag editor dialog for a lorebook with autocomplete suggestions.
 */
export function editWorldTagsDialog({ worldName, currentTags = [], allKnownTags = [] }) {
    return openSubModal({
        title: '编辑世界书标签',
        width: '480px',
        build({ body, footer, close }) {
            let draft = [...currentTags];

            const hint = document.createElement('div');
            hint.className = 'slm-field-hint';
            hint.textContent = `正在编辑“${worldName}”的标签（回车添加，点击下方已有标签快速复用）：`;

            const chipBox = document.createElement('div');
            chipBox.className = 'slm-tag-draft-box';

            const inputRow = document.createElement('div');
            inputRow.className = 'slm-inline-row';
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'slm-input';
            input.maxLength = 80;
            input.placeholder = '输入标签名后按 Enter…';
            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'slm-btn slm-btn-secondary';
            addBtn.textContent = '添加';
            inputRow.append(input, addBtn);

            const suggestBox = document.createElement('div');
            suggestBox.className = 'slm-tag-suggestions';

            const renderDraft = () => {
                chipBox.innerHTML = draft.length
                    ? draft.map(t => `<span class="slm-tag-chip"><span>${esc(t)}</span><button type="button" data-remove-tag="${esc(t)}" aria-label="移除 ${esc(t)}">&times;</button></span>`).join('')
                    : '<span class="slm-muted">暂无标签</span>';

                const q = input.value.trim().toLowerCase();
                const lowerSet = new Set(draft.map(t => t.toLowerCase()));
                const candidates = allKnownTags.filter(t => !lowerSet.has(t.toLowerCase()) && (!q || t.toLowerCase().includes(q)));
                suggestBox.innerHTML = candidates.length
                    ? candidates.slice(0, 30).map(t => `<button type="button" class="slm-tag-suggest-btn" data-add-tag="${esc(t)}">+ ${esc(t)}</button>`).join('')
                    : '';
            };

            const addTag = (raw = input.value) => {
                const trimmed = String(raw || '').trim();
                if (!trimmed) return true;
                if (trimmed.length > 80) {
                    showToast('标签长度不能超过 80 个字符', 'warning');
                    return false;
                }
                const lower = trimmed.toLowerCase();
                const canonical = allKnownTags.find(t => t.toLowerCase() === lower) || trimmed;
                if (!draft.some(t => t.toLowerCase() === lower)) {
                    draft.push(canonical);
                }
                input.value = '';
                renderDraft();
                input.focus();
                return true;
            };

            addBtn.addEventListener('click', () => addTag());
            input.addEventListener('input', renderDraft);
            input.addEventListener('keydown', e => {
                if (e.key === 'Enter' && !e.isComposing) {
                    e.preventDefault();
                    addTag();
                }
            });

            chipBox.addEventListener('click', e => {
                const rm = e.target.closest('[data-remove-tag]');
                if (rm) {
                    draft = draft.filter(t => t !== rm.dataset.removeTag);
                    renderDraft();
                }
            });
            suggestBox.addEventListener('click', e => {
                const add = e.target.closest('[data-add-tag]');
                if (add) addTag(add.dataset.addTag);
            });

            body.append(hint, chipBox, inputRow, suggestBox);
            renderDraft();

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => close(null));

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'slm-btn slm-btn-primary';
            saveBtn.textContent = '保存标签';
            saveBtn.addEventListener('click', () => {
                if (!addTag()) return;
                close([...draft]);
            });

            footer.append(cancelBtn, saveBtn);
            requestAnimationFrame(() => input.focus());
        },
    });
}

/**
 * Target lorebook selector for cross-book Copy / Move of selected entries.
 * Supports picking an existing lorebook OR entering a new lorebook name to create on the fly.
 */
export function pickTargetWorldDialog({
    title = '选择目标世界书',
    description = '',
    worlds = [],
    excludeWorld = '',
    getEntryCount = () => null,
    confirmLabel = '确定执行',
}) {
    return openSubModal({
        title,
        width: '500px',
        build({ body, footer, close }) {
            let selectedWorld = '';
            let query = '';

            const desc = document.createElement('p');
            desc.className = 'slm-field-hint';
            desc.textContent = description;

            const searchInput = document.createElement('input');
            searchInput.type = 'search';
            searchInput.className = 'slm-input';
            searchInput.placeholder = '搜索目标世界书，或直接输入新世界书名称新建…';
            searchInput.autocomplete = 'off';

            const listEl = document.createElement('div');
            listEl.className = 'slm-picker-list';

            const available = worlds
                .filter(w => w.file_id !== excludeWorld)
                .sort((a, b) => compareNatural(a.file_id, b.file_id));

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => close(null));

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'slm-btn slm-btn-primary';
            okBtn.textContent = confirmLabel;
            okBtn.disabled = true;

            const render = () => {
                const q = query.trim().toLowerCase();
                const filtered = available.filter(w => !q || w.file_id.toLowerCase().includes(q));
                let html = '';

                const newCandidate = sanitizeWorldName(query.trim());
                const exactExists = worlds.some(w => w.file_id.toLowerCase() === newCandidate.toLowerCase());
                if (newCandidate && !exactExists) {
                    const isSel = selectedWorld === `__create__:${newCandidate}`;
                    html += `
                        <button type="button" class="slm-picker-row ${isSel ? 'slm-selected' : ''}" data-pick="__create__:${esc(newCandidate)}">
                            <i class="fa-solid fa-plus"></i>
                            <span class="slm-picker-name">新建世界书并写入：<strong>${esc(newCandidate)}</strong></span>
                        </button>`;
                }

                for (const w of filtered) {
                    const cnt = getEntryCount(w.file_id);
                    const isSel = selectedWorld === w.file_id;
                    html += `
                        <button type="button" class="slm-picker-row ${isSel ? 'slm-selected' : ''}" data-pick="${esc(w.file_id)}">
                            <i class="fa-solid fa-book"></i>
                            <span class="slm-picker-name">${esc(w.file_id)}</span>
                            <span class="slm-picker-meta">${cnt !== null ? `${cnt} 条目` : ''}</span>
                        </button>`;
                }

                if (!html) {
                    html = '<div class="slm-empty-hint">没有匹配的世界书，可输入新名称直接创建。</div>';
                }
                listEl.innerHTML = html;
                okBtn.disabled = !selectedWorld;
            };

            let composing = false;
            searchInput.addEventListener('compositionstart', () => { composing = true; });
            searchInput.addEventListener('compositionend', () => {
                composing = false;
                query = searchInput.value;
                render();
            });
            searchInput.addEventListener('input', () => {
                if (composing) return;
                query = searchInput.value;
                render();
            });

            listEl.addEventListener('click', e => {
                const row = e.target.closest('[data-pick]');
                if (!row) return;
                selectedWorld = row.dataset.pick;
                render();
            });
            listEl.addEventListener('dblclick', e => {
                const row = e.target.closest('[data-pick]');
                if (!row) return;
                selectedWorld = row.dataset.pick;
                okBtn.click();
            });

            okBtn.addEventListener('click', () => {
                if (!selectedWorld) return;
                if (selectedWorld.startsWith('__create__:')) {
                    close({ targetWorld: selectedWorld.slice('__create__:'.length), createNew: true });
                } else {
                    close({ targetWorld: selectedWorld, createNew: false });
                }
            });

            body.append(desc, searchInput, listEl);
            footer.append(cancelBtn, okBtn);
            render();
            requestAnimationFrame(() => searchInput.focus());
        },
    });
}

/**
 * Batch entry parameter editor dialog.
 * Only checked fields are included in the returned patch object.
 */
export function batchEditEntriesDialog({ selectedCount }) {
    return openSubModal({
        title: `批量修改条目参数（已选 ${selectedCount} 条）`,
        width: '560px',
        build({ body, footer, close }) {
            body.innerHTML = `
                <p class="slm-field-hint">勾选需要统一修改的字段，未勾选的字段将保持各条目原有值不变：</p>
                <div class="slm-batch-form">
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="state"> 触发状态</label>
                        <select class="slm-select" id="slm-batch-state" disabled>
                            <option value="normal">Normal（关键词触发）</option>
                            <option value="constant">Constant（常驻激活）</option>
                            <option value="vectorized">Vectorized（向量检索）</option>
                        </select>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="position"> 插入位置 (Position)</label>
                        <select class="slm-select" id="slm-batch-position" disabled>
                            ${POSITION_OPTIONS.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="slm-batch-row" id="slm-batch-depth-wrap">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="depth"> 插入深度 (Depth) / Role</label>
                        <div class="slm-inline-row">
                            <input type="number" class="slm-input" id="slm-batch-depth" value="4" min="0" disabled style="width:90px">
                            <select class="slm-select" id="slm-batch-role" disabled>
                                ${ROLE_OPTIONS.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('')}
                            </select>
                        </div>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="order"> 插入顺序 (Order)</label>
                        <input type="number" class="slm-input" id="slm-batch-order" value="100" disabled>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="probability"> 触发概率 (%)</label>
                        <input type="number" class="slm-input" id="slm-batch-probability" value="100" min="0" max="100" disabled>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="group"> 互斥组 (Inclusion Group)</label>
                        <input type="text" class="slm-input" id="slm-batch-group" placeholder="输入分组名（留空可清除分组）" disabled>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="recursion"> 递归控制</label>
                        <div class="slm-inline-checks">
                            <label><input type="checkbox" id="slm-batch-excl-rec" disabled> 不可被递归触发</label>
                            <label><input type="checkbox" id="slm-batch-prev-rec" disabled> 阻止继续递归</label>
                        </div>
                    </div>
                    <div class="slm-batch-row">
                        <label class="slm-batch-check"><input type="checkbox" data-enable="ignoreBudget"> Token 预算</label>
                        <label><input type="checkbox" id="slm-batch-ignore-budget" disabled> 无视 Token 预算上限</label>
                    </div>
                </div>
            `;

            const syncDisabled = () => {
                const enabled = key => Boolean(body.querySelector(`[data-enable="${key}"]`)?.checked);
                body.querySelector('#slm-batch-state').disabled = !enabled('state');
                body.querySelector('#slm-batch-position').disabled = !enabled('position');
                body.querySelector('#slm-batch-depth').disabled = !enabled('depth');
                body.querySelector('#slm-batch-role').disabled = !enabled('depth');
                body.querySelector('#slm-batch-order').disabled = !enabled('order');
                body.querySelector('#slm-batch-probability').disabled = !enabled('probability');
                body.querySelector('#slm-batch-group').disabled = !enabled('group');
                body.querySelector('#slm-batch-excl-rec').disabled = !enabled('recursion');
                body.querySelector('#slm-batch-prev-rec').disabled = !enabled('recursion');
                body.querySelector('#slm-batch-ignore-budget').disabled = !enabled('ignoreBudget');
            };

            body.addEventListener('change', syncDisabled);

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => close(null));

            const applyBtn = document.createElement('button');
            applyBtn.type = 'button';
            applyBtn.className = 'slm-btn slm-btn-primary';
            applyBtn.textContent = '应用批量修改';
            applyBtn.addEventListener('click', () => {
                const enabled = key => Boolean(body.querySelector(`[data-enable="${key}"]`)?.checked);
                const patch = {};
                if (enabled('state')) {
                    const st = body.querySelector('#slm-batch-state').value;
                    patch.constant = st === 'constant';
                    patch.vectorized = st === 'vectorized';
                }
                if (enabled('position')) {
                    patch.position = Number(body.querySelector('#slm-batch-position').value) || 0;
                }
                if (enabled('depth')) {
                    patch.depth = Math.max(0, Number(body.querySelector('#slm-batch-depth').value) || 0);
                    patch.role = Number(body.querySelector('#slm-batch-role').value) || 0;
                }
                if (enabled('order')) {
                    patch.order = Number(body.querySelector('#slm-batch-order').value) || 0;
                }
                if (enabled('probability')) {
                    const p = Math.min(100, Math.max(0, Number(body.querySelector('#slm-batch-probability').value) || 0));
                    patch.probability = p;
                    patch.useProbability = true;
                }
                if (enabled('group')) {
                    patch.group = body.querySelector('#slm-batch-group').value.trim();
                }
                if (enabled('recursion')) {
                    patch.excludeRecursion = body.querySelector('#slm-batch-excl-rec').checked;
                    patch.preventRecursion = body.querySelector('#slm-batch-prev-rec').checked;
                }
                if (enabled('ignoreBudget')) {
                    patch.ignoreBudget = body.querySelector('#slm-batch-ignore-budget').checked;
                }
                if (Object.keys(patch).length === 0) {
                    showToast('请至少勾选一项需要修改的参数', 'warning');
                    return;
                }
                close(patch);
            });

            footer.append(cancelBtn, applyBtn);
        },
    });
}

/**
 * Unified Lorebook Binding Modal:
 *  - mode = 'primary': Membership editor for characters' Primary Lorebook (`extensions.world`)
 *  - mode = 'aux': Membership editor for characters' Additional Lorebooks (`world_info.charLore`, no primary warning)
 *  - mode = 'chats': Bind/unbind single-character chats (`chat_metadata.world_info`), locking ST's currently open chat
 */
export function openBindingModal({
    mode = 'primary',
    worldName,
    adapter,
    initialAuxAvatars = [],
    boundChats = [],
    initialChatTab = 'browse',
}) {
    const modeTitles = {
        primary: `主世界书绑定管理 — ${worldName}`,
        aux: `附加世界书 (Additional) 管理 — ${worldName}`,
        chats: `单聊世界书绑定 — ${worldName}`,
    };

    return openSubModal({
        title: modeTitles[mode] || modeTitles.primary,
        width: '620px',
        build({ body, footer, close }) {
            if (mode === 'primary' || mode === 'aux') {
                const characters = adapter.getCharacters();
                const isAux = mode === 'aux';
                const initialSet = new Set(
                    isAux
                        ? initialAuxAvatars
                        : characters.filter(c => c.world === worldName).map(c => c.avatar),
                );
                const selectedSet = new Set(initialSet);
                let searchQuery = '';
                let onlyCurrent = false;

                body.innerHTML = `
                    <div class="slm-field-hint">
                        ${isAux
                            ? `勾选需要挂载 <strong>${esc(worldName)}</strong> 作为<strong>附加世界书</strong>的角色，取消勾选则移除。不会更改角色卡原本的主世界书。`
                            : `勾选需要将 <strong>${esc(worldName)}</strong> 设为<strong>角色主世界书</strong>的角色，取消已勾选角色则解除绑定。`}
                    </div>
                    <div class="slm-binding-toolbar">
                        <input type="search" class="slm-input" id="slm-bind-search" placeholder="搜索角色名称或标签…" autocomplete="off">
                        <label class="slm-check-inline"><input type="checkbox" id="slm-bind-only-cur"> 仅看已关联</label>
                        <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm" id="slm-bind-toggle-all">全选列表</button>
                    </div>
                    <div class="slm-picker-list" id="slm-bind-list"></div>
                `;

                const listEl = body.querySelector('#slm-bind-list');
                const searchEl = body.querySelector('#slm-bind-search');
                const onlyCurEl = body.querySelector('#slm-bind-only-cur');
                const toggleAllBtn = body.querySelector('#slm-bind-toggle-all');

                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'slm-btn slm-btn-secondary';
                cancelBtn.textContent = '取消';
                cancelBtn.addEventListener('click', () => close(false));

                const statusSpan = document.createElement('span');
                statusSpan.className = 'slm-footer-status';

                const applyBtn = document.createElement('button');
                applyBtn.type = 'button';
                applyBtn.className = 'slm-btn slm-btn-primary';
                applyBtn.textContent = '保存绑定变更';

                const getVisibleChars = () => {
                    const q = searchQuery.trim().toLowerCase();
                    return characters.filter(c => {
                        if (onlyCurrent && !selectedSet.has(c.avatar) && !initialSet.has(c.avatar)) return false;
                        if (!q) return true;
                        return c.name.toLowerCase().includes(q)
                            || c.avatar.toLowerCase().includes(q)
                            || c.tags.some(t => t.toLowerCase().includes(q));
                    });
                };

                const computeDiff = () => {
                    const toAdd = [...selectedSet].filter(a => !initialSet.has(a));
                    const toRemove = [...initialSet].filter(a => !selectedSet.has(a));
                    return { toAdd, toRemove };
                };

                const render = () => {
                    const visible = getVisibleChars();
                    if (!visible.length) {
                        listEl.innerHTML = '<div class="slm-empty-hint">没有匹配的角色</div>';
                    } else {
                        listEl.innerHTML = visible.map(c => {
                            const checked = selectedSet.has(c.avatar);
                            const warnOtherPrimary = !isAux && c.world && c.world !== worldName;
                            const badge = c.world === worldName && !isAux
                                ? '<span class="slm-badge slm-badge-ok">当前主书</span>'
                                : warnOtherPrimary
                                    ? `<span class="slm-badge slm-badge-warn" title="当前主世界书：${esc(c.world)}"><i class="fa-solid fa-triangle-exclamation"></i> 原主书: ${esc(c.world)}</span>`
                                    : '';
                            return `
                                <button type="button" class="slm-picker-row ${checked ? 'slm-selected' : ''}" data-avatar="${esc(c.avatar)}">
                                    <span class="slm-check-box">${checked ? '<i class="fa-solid fa-check"></i>' : ''}</span>
                                    ${c.thumbnail ? `<img class="slm-avatar-sm" src="${esc(c.thumbnail)}" alt="" loading="lazy">` : '<i class="fa-solid fa-user slm-avatar-fallback"></i>'}
                                    <span class="slm-picker-name">${esc(c.name)}</span>
                                    ${badge}
                                </button>`;
                        }).join('');
                    }

                    const { toAdd, toRemove } = computeDiff();
                    const totalChanges = toAdd.length + toRemove.length;
                    applyBtn.disabled = totalChanges === 0;
                    statusSpan.textContent = totalChanges
                        ? `待应用：新增 ${toAdd.length}，移除 ${toRemove.length}`
                        : `当前已关联 ${selectedSet.size} 个角色`;

                    const allVisSelected = visible.length > 0 && visible.every(c => selectedSet.has(c.avatar));
                    toggleAllBtn.textContent = allVisSelected ? '取消全选' : '全选列表';
                };

                let composing = false;
                searchEl.addEventListener('compositionstart', () => { composing = true; });
                searchEl.addEventListener('compositionend', () => {
                    composing = false;
                    searchQuery = searchEl.value;
                    render();
                });
                searchEl.addEventListener('input', () => {
                    if (composing) return;
                    searchQuery = searchEl.value;
                    render();
                });
                onlyCurEl.addEventListener('change', () => {
                    onlyCurrent = onlyCurEl.checked;
                    render();
                });
                toggleAllBtn.addEventListener('click', () => {
                    const visible = getVisibleChars();
                    const allSelected = visible.length > 0 && visible.every(c => selectedSet.has(c.avatar));
                    for (const c of visible) {
                        if (allSelected) selectedSet.delete(c.avatar);
                        else selectedSet.add(c.avatar);
                    }
                    render();
                });
                listEl.addEventListener('click', e => {
                    const row = e.target.closest('[data-avatar]');
                    if (!row) return;
                    const av = row.dataset.avatar;
                    if (selectedSet.has(av)) selectedSet.delete(av);
                    else selectedSet.add(av);
                    render();
                });

                applyBtn.addEventListener('click', async () => {
                    let { toAdd, toRemove } = computeDiff();
                    if (!toAdd.length && !toRemove.length) return;

                    if (!isAux) {
                        const charByAv = new Map(characters.map(c => [c.avatar, c]));
                        const conflicts = toAdd.filter(av => {
                            const cur = charByAv.get(av)?.world;
                            return cur && cur !== worldName;
                        });
                        if (conflicts.length > 0) {
                            const action = await choiceDialog({
                                title: '存在主世界书冲突',
                                message: `所选角色中有 ${conflicts.length} 个已绑定其他主世界书，是否将其替换为“${worldName}”？`,
                                choices: [
                                    { id: 'skip', label: '跳过冲突角色' },
                                    { id: 'replace', label: '替换主世界书', primary: true },
                                ],
                            });
                            if (!action) return;
                            if (action === 'skip') {
                                const conflictSet = new Set(conflicts);
                                toAdd = toAdd.filter(av => !conflictSet.has(av));
                            }
                        }
                    }

                    if (!toAdd.length && !toRemove.length) {
                        showToast('没有需要更新的角色绑定', 'info');
                        return;
                    }

                    applyBtn.disabled = true;
                    applyBtn.textContent = '正在保存…';
                    let added = 0;
                    let removed = 0;
                    try {
                        for (const av of toAdd) {
                            if (isAux) {
                                const cur = await adapter.getCharacterAdditionalWorlds(av);
                                if (await adapter.setCharacterAdditionalWorlds(av, [...cur, worldName])) added++;
                            } else if (await adapter.setCharacterPrimaryWorld(av, worldName)) {
                                added++;
                            }
                        }
                        for (const av of toRemove) {
                            if (isAux) {
                                const cur = await adapter.getCharacterAdditionalWorlds(av);
                                if (await adapter.setCharacterAdditionalWorlds(av, cur.filter(b => b !== worldName))) removed++;
                            } else if (await adapter.setCharacterPrimaryWorld(av, '')) {
                                removed++;
                            }
                        }
                    } finally {
                        applyBtn.disabled = false;
                        applyBtn.textContent = '保存绑定变更';
                    }

                    showToast(
                        `${isAux ? '附加世界书' : '主世界书'}已更新：新增 ${added}，移除 ${removed}`,
                        'success',
                    );
                    close(true);
                });

                footer.append(statusSpan, cancelBtn, applyBtn);
                render();
                requestAnimationFrame(() => searchEl.focus());
                return;
            }

            // ==========================================
            // Chats Binding Mode (`mode === 'chats'`)
            // ==========================================
            const characters = adapter.getCharacters();
            let activeSubTab = initialChatTab === 'manage' && boundChats.length ? 'manage' : 'browse';
            let pickedChar = null;
            let charChats = [];
            let loadingChats = false;
            let searchQuery = '';
            const selectedChats = new Set(); // file_name in browse, or `${avatar}::${file_name}` in manage
            const localBoundChats = boundChats.map(c => ({ ...c }));

            body.innerHTML = `
                <div class="slm-subtabs">
                    <button type="button" class="slm-subtab" data-subtab="browse"><i class="fa-solid fa-folder-tree"></i> 按角色选择聊天绑定</button>
                    <button type="button" class="slm-subtab" data-subtab="manage"><i class="fa-solid fa-list-check"></i> 已绑定单聊 (<span id="slm-bound-chat-cnt">${localBoundChats.length}</span>)</button>
                </div>
                <div class="slm-field-hint" id="slm-chat-bind-hint"></div>
                <div class="slm-binding-toolbar">
                    <button type="button" class="slm-btn slm-btn-secondary slm-btn-sm slm-hidden" id="slm-chat-back-btn"><i class="fa-solid fa-arrow-left"></i> 返回角色列表</button>
                    <input type="search" class="slm-input" id="slm-chat-bind-search" placeholder="搜索角色…" autocomplete="off">
                </div>
                <div class="slm-picker-list" id="slm-chat-bind-list"></div>
            `;

            const hintEl = body.querySelector('#slm-chat-bind-hint');
            const backBtn = body.querySelector('#slm-chat-back-btn');
            const searchEl = body.querySelector('#slm-chat-bind-search');
            const listEl = body.querySelector('#slm-chat-bind-list');
            const boundCntEl = body.querySelector('#slm-bound-chat-cnt');

            const statusSpan = document.createElement('span');
            statusSpan.className = 'slm-footer-status';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'slm-btn slm-btn-secondary';
            cancelBtn.textContent = '关闭';
            cancelBtn.addEventListener('click', () => close(false));

            const applyBtn = document.createElement('button');
            applyBtn.type = 'button';
            applyBtn.className = 'slm-btn slm-btn-primary';
            applyBtn.textContent = '绑定选中聊天';
            applyBtn.disabled = true;

            const renderChatsModal = () => {
                body.querySelectorAll('.slm-subtab').forEach(btn => {
                    btn.classList.toggle('slm-active', btn.dataset.subtab === activeSubTab);
                });
                boundCntEl.textContent = String(localBoundChats.length);

                const q = searchQuery.trim().toLowerCase();

                if (activeSubTab === 'manage') {
                    backBtn.classList.add('slm-hidden');
                    searchEl.placeholder = '搜索已绑定的角色或聊天名…';
                    hintEl.textContent = `以下单聊已绑定“${worldName}”。勾选后可批量解除绑定（正在酒馆中打开的活跃聊天已锁定保护）。`;
                    applyBtn.textContent = '解除选中绑定';
                    applyBtn.className = 'slm-btn slm-btn-danger';

                    const rows = localBoundChats.filter(c => {
                        if (!q) return true;
                        const clean = String(c.file_name || '').replace(/\.jsonl$/i, '');
                        return `${c.charName} ${clean}`.toLowerCase().includes(q);
                    });

                    if (!rows.length) {
                        listEl.innerHTML = '<div class="slm-empty-hint">暂无绑定到此世界书的单聊</div>';
                    } else {
                        listEl.innerHTML = rows.map(c => {
                            const clean = String(c.file_name || '').replace(/\.jsonl$/i, '');
                            const locked = adapter.isChatOpenInST(c.avatar, c.file_name);
                            const key = `${c.avatar}::${c.file_name}`;
                            const checked = !locked && selectedChats.has(key);
                            return `
                                <button type="button" class="slm-picker-row ${checked ? 'slm-selected' : ''} ${locked ? 'slm-locked' : ''}" data-manage-key="${esc(key)}" data-locked="${locked ? '1' : '0'}">
                                    ${locked
                                        ? '<i class="fa-solid fa-lock slm-lock-icon" title="当前正在酒馆打开"></i>'
                                        : `<span class="slm-check-box">${checked ? '<i class="fa-solid fa-check"></i>' : ''}</span>`}
                                    <span class="slm-picker-name"><strong>${esc(c.charName)}</strong> · ${esc(clean)}</span>
                                    ${locked ? '<span class="slm-badge slm-badge-warn">酒馆打开中</span>' : ''}
                                </button>`;
                        }).join('');
                    }

                    applyBtn.disabled = selectedChats.size === 0;
                    statusSpan.textContent = selectedChats.size ? `已选 ${selectedChats.size} 个单聊待解绑` : '';
                    return;
                }

                // Browse mode
                applyBtn.textContent = '绑定选中聊天';
                applyBtn.className = 'slm-btn slm-btn-primary';

                if (!pickedChar) {
                    backBtn.classList.add('slm-hidden');
                    searchEl.placeholder = '搜索角色名称…';
                    hintEl.textContent = `先选择一位角色，再勾选需要将“${worldName}”绑定到的单聊记录（单聊仅绑定单本世界书，正在打开的活跃聊天自动锁定）：`;
                    applyBtn.disabled = true;
                    statusSpan.textContent = '';

                    const visibleChars = characters.filter(c => !q || c.name.toLowerCase().includes(q) || c.avatar.toLowerCase().includes(q));
                    listEl.innerHTML = visibleChars.length
                        ? visibleChars.map(c => `
                            <button type="button" class="slm-picker-row" data-pick-char="${esc(c.avatar)}">
                                ${c.thumbnail ? `<img class="slm-avatar-sm" src="${esc(c.thumbnail)}" alt="" loading="lazy">` : '<i class="fa-solid fa-user slm-avatar-fallback"></i>'}
                                <span class="slm-picker-name">${esc(c.name)}</span>
                                <i class="fa-solid fa-chevron-right slm-muted"></i>
                            </button>`).join('')
                        : '<div class="slm-empty-hint">未找到匹配角色</div>';
                    return;
                }

                backBtn.classList.remove('slm-hidden');
                searchEl.placeholder = `搜索 ${pickedChar.name} 的单聊…`;
                hintEl.textContent = `正在选择“${pickedChar.name}”的聊天记录以绑定“${worldName}”：`;

                if (loadingChats) {
                    listEl.innerHTML = '<div class="slm-empty-hint"><i class="fa-solid fa-spinner fa-spin"></i> 正在加载聊天列表…</div>';
                    applyBtn.disabled = true;
                    return;
                }

                const visibleChats = charChats.filter(ch => {
                    const clean = String(ch.file_name || '').replace(/\.jsonl$/i, '');
                    return !q || clean.toLowerCase().includes(q);
                });

                if (!visibleChats.length) {
                    listEl.innerHTML = '<div class="slm-empty-hint">该角色下没有匹配的单聊记录</div>';
                } else {
                    listEl.innerHTML = visibleChats.map(ch => {
                        const file = ch.file_name;
                        const clean = String(file || '').replace(/\.jsonl$/i, '');
                        const cur = ch.chat_metadata?.world_info || '';
                        const locked = adapter.isChatOpenInST(pickedChar.avatar, file);
                        const checked = !locked && selectedChats.has(file);
                        const badge = locked
                            ? '<span class="slm-badge slm-badge-warn">酒馆打开中</span>'
                            : cur === worldName
                                ? '<span class="slm-badge slm-badge-ok">已绑此书</span>'
                                : cur
                                    ? `<span class="slm-badge slm-badge-warn" title="当前绑定：${esc(cur)}">已绑: ${esc(cur)}</span>`
                                    : '';
                        return `
                            <button type="button" class="slm-picker-row ${checked ? 'slm-selected' : ''} ${locked ? 'slm-locked' : ''}" data-pick-chat="${esc(file)}" data-locked="${locked ? '1' : '0'}">
                                ${locked
                                    ? '<i class="fa-solid fa-lock slm-lock-icon"></i>'
                                    : `<span class="slm-check-box">${checked ? '<i class="fa-solid fa-check"></i>' : ''}</span>`}
                                <span class="slm-picker-name">${esc(clean)}</span>
                                ${badge}
                            </button>`;
                    }).join('');
                }

                applyBtn.disabled = selectedChats.size === 0;
                statusSpan.textContent = selectedChats.size ? `已选 ${selectedChats.size} 个聊天` : '';
            };

            body.querySelector('.slm-subtabs').addEventListener('click', e => {
                const btn = e.target.closest('[data-subtab]');
                if (!btn || btn.dataset.subtab === activeSubTab) return;
                activeSubTab = btn.dataset.subtab;
                selectedChats.clear();
                searchQuery = '';
                searchEl.value = '';
                renderChatsModal();
            });

            backBtn.addEventListener('click', () => {
                pickedChar = null;
                charChats = [];
                selectedChats.clear();
                searchQuery = '';
                searchEl.value = '';
                renderChatsModal();
            });

            let composing = false;
            searchEl.addEventListener('compositionstart', () => { composing = true; });
            searchEl.addEventListener('compositionend', () => {
                composing = false;
                searchQuery = searchEl.value;
                renderChatsModal();
            });
            searchEl.addEventListener('input', () => {
                if (composing) return;
                searchQuery = searchEl.value;
                renderChatsModal();
            });

            listEl.addEventListener('click', async e => {
                const lockedEl = e.target.closest('[data-locked="1"]');
                if (lockedEl) {
                    showToast('该聊天当前正在酒馆中打开，请先在酒馆切换到其他聊天后再修改绑定', 'warning', 4500);
                    return;
                }
                const charRow = e.target.closest('[data-pick-char]');
                if (charRow) {
                    pickedChar = characters.find(c => c.avatar === charRow.dataset.pickChar) || null;
                    if (!pickedChar) return;
                    selectedChats.clear();
                    searchQuery = '';
                    searchEl.value = '';
                    loadingChats = true;
                    renderChatsModal();
                    charChats = await adapter.listCharacterChats(pickedChar.avatar);
                    loadingChats = false;
                    renderChatsModal();
                    return;
                }
                const chatRow = e.target.closest('[data-pick-chat]');
                if (chatRow) {
                    const f = chatRow.dataset.pickChat;
                    if (selectedChats.has(f)) selectedChats.delete(f);
                    else selectedChats.add(f);
                    renderChatsModal();
                    return;
                }
                const mRow = e.target.closest('[data-manage-key]');
                if (mRow) {
                    const k = mRow.dataset.manageKey;
                    if (selectedChats.has(k)) selectedChats.delete(k);
                    else selectedChats.add(k);
                    renderChatsModal();
                }
            });

            applyBtn.addEventListener('click', async () => {
                if (!selectedChats.size) return;

                if (activeSubTab === 'manage') {
                    const ok = await confirmDialog({
                        title: '解除单聊世界书绑定？',
                        message: `确定从选中的 ${selectedChats.size} 个单聊中解除世界书“${worldName}”的绑定吗？`,
                        confirmLabel: '解除绑定',
                        danger: true,
                    });
                    if (!ok) return;
                    applyBtn.disabled = true;
                    let unbound = 0;
                    for (const key of [...selectedChats]) {
                        const item = localBoundChats.find(c => `${c.avatar}::${c.file_name}` === key);
                        if (!item) continue;
                        const res = await adapter.setChatBoundWorld({ avatar: item.avatar, name: item.charName }, item.file_name, '');
                        if (res.ok) unbound++;
                    }
                    showToast(`已解除 ${unbound} 个单聊的绑定`, 'success');
                    close({ changed: unbound > 0 });
                    return;
                }

                if (!pickedChar) return;
                let targets = charChats.filter(ch => selectedChats.has(ch.file_name) && !adapter.isChatOpenInST(pickedChar.avatar, ch.file_name));
                const conflicts = targets.filter(ch => {
                    const cur = ch.chat_metadata?.world_info || '';
                    return cur && cur !== worldName;
                });

                if (conflicts.length > 0) {
                    const action = await choiceDialog({
                        title: '单聊已绑定其他世界书',
                        message: `所选聊天中有 ${conflicts.length} 个已绑定其他世界书，是否替换为“${worldName}”？`,
                        choices: [
                            { id: 'skip', label: '跳过冲突聊天' },
                            { id: 'replace', label: '替换绑定', primary: true },
                        ],
                    });
                    if (!action) return;
                    if (action === 'skip') {
                        targets = targets.filter(ch => {
                            const cur = ch.chat_metadata?.world_info || '';
                            return !cur || cur === worldName;
                        });
                    }
                }

                targets = targets.filter(ch => (ch.chat_metadata?.world_info || '') !== worldName);
                if (!targets.length) {
                    showToast('所选聊天已绑定当前世界书，无需重复写入', 'info');
                    return;
                }

                applyBtn.disabled = true;
                let bound = 0;
                for (const ch of targets) {
                    const res = await adapter.setChatBoundWorld(pickedChar, ch.file_name, worldName);
                    if (res.ok) bound++;
                }
                showToast(`已成功将“${worldName}”绑定至 ${bound} 个单聊`, 'success');
                close({ changed: bound > 0 });
            });

            footer.append(statusSpan, cancelBtn, applyBtn);
            renderChatsModal();
        },
    });
}
