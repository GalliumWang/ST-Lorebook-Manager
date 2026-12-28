import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('style.css & manifest.json: strict slm-* CSS namespace, z-index contract, viewport sizing, and lifecycle hooks', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, '1.2.0');
    assert.deepEqual(manifest.hooks, {
        activate: 'onActivate',
        enable: 'onEnable',
        disable: 'onDisable',
        delete: 'onDisable',
    });

    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'style.css'), 'utf8');
    assert.match(css, /z-index:\s*3010\b/, 'Workbench must sit at z-index 3010');
    assert.match(css, /z-index:\s*3100\b/, 'Sub-modals must sit at z-index 3100');
    assert.match(css, /z-index:\s*3150\b/, 'Toast stack must sit at z-index 3150');
    assert.match(css, /width:\s*100dvw\b/, 'Workbench/modals must declare explicit 100dvw width against mobile fixed-body collapse');
    assert.match(css, /height:\s*calc\(100dvh\s*-/, 'Workbench must declare explicit calc(100dvh - ...) height');
    assert.doesNotMatch(css, /color-mix\(/, 'Must not rely on unguarded color-mix()');

    // Strip comments and @keyframes blocks, unwrap @media headers, then verify every selector starts with #slm- or .slm-
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const withoutKeyframes = withoutComments.replace(/@keyframes\s+slm\w+\s*\{[\s\S]*?\}\s*\}/g, '');
    const unwrappedMedia = withoutKeyframes.replace(/@media\s*\([^)]*\)\s*\{/g, '');
    const ruleHeaders = [...unwrappedMedia.matchAll(/([^{}@]+)\{/g)].map(m => m[1].trim()).filter(Boolean);

    assert.ok(ruleHeaders.length > 40);
    for (const header of ruleHeaders) {
        const selectors = header.split(',').map(s => s.trim()).filter(Boolean);
        for (const sel of selectors) {
            assert.match(
                sel,
                /^(#slm-|\.slm-)/,
                `Unscoped CSS selector detected outside slm-* namespace: "${sel}"`,
            );
        }
    }

    // Ensure zero AI generation / web scraper / CharacterLibrary coupling in runtime source
    for (const rel of ['index.js', 'src/adapter.js', 'src/manager.js', 'src/dialogs.js', 'src/schema.js', 'src/folders.js']) {
        const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
        assert.doesNotMatch(src, /openCharModalElevated/);
        assert.doesNotMatch(src, /Generate with AI/i);
        assert.doesNotMatch(src, /new\s+KeyboardEvent\(\s*['"]keydown['"]\s*,\s*\{\s*key:\s*['"]Escape['"]/);
    }
});

// Lightweight zero-dependency DOM shim to exercise index.js lifecycle + manager.js interactive flows
function installMiniDOM() {
    class ClassList {
        constructor(el) {
            this.el = el;
            this.set = new Set();
        }
        _syncFromString(str) {
            this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
        }
        _toString() {
            return [...this.set].join(' ');
        }
        add(...names) { names.forEach(n => n && this.set.add(n)); }
        remove(...names) { names.forEach(n => this.set.delete(n)); }
        contains(n) { return this.set.has(n); }
        toggle(n, force) {
            const should = force === undefined ? !this.set.has(n) : Boolean(force);
            if (should) this.set.add(n);
            else this.set.delete(n);
            return should;
        }
    }

    function decodeEntities(str) {
        return String(str || '')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, '&');
    }

    function camelCaseData(attrName) {
        return attrName
            .slice(5)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    }

    class MiniElement {
        constructor(tagName) {
            this.tagName = String(tagName || 'DIV').toUpperCase();
            this.id = '';
            this.classList = new ClassList(this);
            this.dataset = {};
            this.attributes = new Map();
            this.style = {
                setProperty(k, v) { this[k] = v; },
            };
            this.children = [];
            this.parentElement = null;
            this.listeners = new Map();
            this._textContent = '';
            this.value = '';
            this.checked = false;
            this.disabled = false;
            this.selectionStart = 0;
            this.selectionEnd = 0;
            this.scrollHeight = 120;
        }

        get className() { return this.classList._toString(); }
        set className(v) { this.classList._syncFromString(v); }

        get firstElementChild() { return this.children[0] || null; }

        get isConnected() {
            let cur = this;
            while (cur) {
                if (cur === globalThis.document?.body || cur === globalThis.document?.documentElement) return true;
                cur = cur.parentElement;
            }
            return false;
        }

        get textContent() {
            if (this.children.length === 0) return this._textContent;
            return this.children.map(c => c.textContent).join('');
        }
        set textContent(v) {
            this.children = [];
            this._textContent = String(v ?? '');
        }

        get innerHTML() {
            return this._rawInner || this._textContent;
        }
        set innerHTML(html) {
            this._rawInner = String(html ?? '');
            this._textContent = '';
            this.children = [];
            const parsed = parseFragment(this._rawInner);
            for (const ch of parsed) this.appendChild(ch);
        }

        setAttribute(k, v) {
            const val = String(v);
            this.attributes.set(k, val);
            if (k === 'id') this.id = val;
            else if (k === 'class') this.className = val;
            else if (k === 'value') this.value = val;
            else if (k === 'checked') this.checked = true;
            else if (k === 'disabled') this.disabled = true;
            else if (k.startsWith('data-')) this.dataset[camelCaseData(k)] = val;
        }
        getAttribute(k) {
            if (k === 'id') return this.id || null;
            if (k === 'class') return this.className || null;
            return this.attributes.has(k) ? this.attributes.get(k) : null;
        }

        appendChild(child) {
            if (!child) return child;
            if (child.parentElement) child.parentElement.removeChild(child);
            child.parentElement = this;
            this.children.push(child);
            return child;
        }
        insertBefore(node, refNode) {
            if (!node) return node;
            if (!refNode) return this.appendChild(node);
            if (node.parentElement) node.parentElement.removeChild(node);
            const idx = this.children.indexOf(refNode);
            if (idx === -1) return this.appendChild(node);
            node.parentElement = this;
            this.children.splice(idx, 0, node);
            return node;
        }
        append(...nodes) {
            for (const n of nodes) {
                if (typeof n === 'string') {
                    const span = new MiniElement('SPAN');
                    span.textContent = n;
                    this.appendChild(span);
                } else if (n) {
                    this.appendChild(n);
                }
            }
        }
        after(node) {
            if (!this.parentElement || !node) return;
            if (node.parentElement) node.parentElement.removeChild(node);
            const idx = this.parentElement.children.indexOf(this);
            node.parentElement = this.parentElement;
            this.parentElement.children.splice(idx + 1, 0, node);
        }
        replaceWith(node) {
            if (!this.parentElement || !node) return;
            if (node.parentElement) node.parentElement.removeChild(node);
            const idx = this.parentElement.children.indexOf(this);
            node.parentElement = this.parentElement;
            this.parentElement.children.splice(idx, 1, node);
            this.parentElement = null;
        }
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx !== -1) {
                this.children.splice(idx, 1);
                child.parentElement = null;
            }
        }
        remove() {
            if (this.parentElement) this.parentElement.removeChild(this);
        }

        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push(fn);
        }
        removeEventListener(type, fn) {
            const arr = this.listeners.get(type);
            if (!arr) return;
            const idx = arr.indexOf(fn);
            if (idx !== -1) arr.splice(idx, 1);
        }
        dispatchEvent(evt) {
            evt.target ??= this;
            let cur = this;
            while (cur) {
                evt.currentTarget = cur;
                const list = [...(cur.listeners.get(evt.type) || [])];
                for (const fn of list) fn.call(cur, evt);
                if (evt._stopped || evt.bubbles === false) break;
                cur = cur.parentElement;
            }
            return !evt.defaultPrevented;
        }
        click() {
            this.dispatchEvent(makeEvent('click', { bubbles: true }));
        }
        focus() {
            globalThis.document.activeElement = this;
        }
        select() {}
        scrollIntoView() {}
        setRangeText(replacement, start, end) {
            const cur = String(this.value ?? '');
            this.value = cur.slice(0, start) + replacement + cur.slice(end);
            this.selectionStart = start + replacement.length;
            this.selectionEnd = this.selectionStart;
        }

        matches(selector) {
            return matchSimpleSelector(this, selector);
        }
        closest(selector) {
            let cur = this;
            while (cur) {
                if (cur.matches?.(selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        }
        querySelectorAll(selector) {
            const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
            const results = [];
            const walk = (node) => {
                for (const ch of node.children) {
                    if (parts.some(p => matchCompoundSelector(ch, p))) results.push(ch);
                    walk(ch);
                }
            };
            walk(this);
            return results;
        }
    }

    function matchCompoundSelector(el, compound) {
        const segments = compound.trim().split(/\s+/);
        let cur = el;
        for (let i = segments.length - 1; i >= 0; i--) {
            if (!cur) return false;
            if (i === segments.length - 1) {
                if (!matchSimpleSelector(cur, segments[i])) return false;
                cur = cur.parentElement;
            } else {
                while (cur && !matchSimpleSelector(cur, segments[i])) {
                    cur = cur.parentElement;
                }
                if (!cur) return false;
                cur = cur.parentElement;
            }
        }
        return true;
    }

    function matchSimpleSelector(el, sel) {
        let rest = sel.trim();
        if (!rest) return false;

        // Tag prefix
        const tagMatch = rest.match(/^[a-zA-Z0-9]+/);
        if (tagMatch) {
            if (el.tagName !== tagMatch[0].toUpperCase()) return false;
            rest = rest.slice(tagMatch[0].length);
        }

        // Attribute selectors [attr="val"] or [attr]
        const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
        let m;
        while ((m = attrRegex.exec(rest)) !== null) {
            const [, attr, expected] = m;
            const actual = attr.startsWith('data-')
                ? el.dataset[camelCaseData(attr)]
                : el.getAttribute(attr);
            if (expected === undefined) {
                if (actual === undefined || actual === null) return false;
            } else if (String(actual ?? '') !== expected) {
                return false;
            }
        }
        rest = rest.replace(attrRegex, '');

        // IDs
        const idMatches = [...rest.matchAll(/#([a-zA-Z0-9_-]+)/g)];
        for (const im of idMatches) {
            if (el.id !== im[1]) return false;
        }
        rest = rest.replace(/#[a-zA-Z0-9_-]+/g, '');

        // Classes
        const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
        for (const cm of clsMatches) {
            if (!el.classList.contains(cm[1])) return false;
        }
        return true;
    }

    const VOID_TAGS = new Set(['INPUT', 'IMG', 'HR', 'BR', 'META', 'LINK']);

    function parseFragment(html) {
        const root = new MiniElement('ROOT');
        const stack = [root];
        const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
        let match;
        while ((match = tokenRe.exec(html)) !== null) {
            const [, closeTag, openTag, attrStr, textNode] = match;
            if (closeTag) {
                const upper = closeTag.toUpperCase();
                while (stack.length > 1 && stack[stack.length - 1].tagName !== upper) {
                    stack.pop();
                }
                if (stack.length > 1) stack.pop();
            } else if (openTag) {
                const el = new MiniElement(openTag);
                const selfClose = /\/\s*$/.test(attrStr) || VOID_TAGS.has(el.tagName);
                const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
                let am;
                while ((am = attrRe.exec(attrStr)) !== null) {
                    if (am[1] === '/') continue;
                    const name = am[1];
                    const val = am[2] ?? am[3] ?? am[4] ?? '';
                    el.setAttribute(name, decodeEntities(val));
                }
                stack[stack.length - 1].appendChild(el);
                if (!selfClose) stack.push(el);
            } else if (textNode) {
                const decoded = decodeEntities(textNode);
                const top = stack[stack.length - 1];
                if (top.tagName === 'TEXTAREA') {
                    top.value += decoded;
                } else if (top.children.length === 0) {
                    top._textContent += decoded;
                }
            }
        }
        return [...root.children];
    }

    function makeEvent(type, extra = {}) {
        return {
            type,
            bubbles: true,
            defaultPrevented: false,
            _stopped: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this._stopped = true; },
            ...extra,
        };
    }

    const docElement = new MiniElement('HTML');
    const body = new MiniElement('BODY');
    docElement.appendChild(body);

    const topBar = new MiniElement('DIV');
    topBar.id = 'top-settings-holder';
    const extDrawer = new MiniElement('DIV');
    extDrawer.className = 'drawer';
    const extToggle = new MiniElement('DIV');
    extToggle.className = 'drawer-toggle';
    const extContent = new MiniElement('DIV');
    extContent.id = 'rm_extensions_block';
    extContent.className = 'drawer-content openDrawer';
    const extSettings = new MiniElement('DIV');
    extSettings.id = 'extensions_settings2';
    extToggle.addEventListener('click', () => {
        extContent.classList.toggle('openDrawer');
    });
    extContent.appendChild(extSettings);
    extDrawer.append(extToggle, extContent);
    topBar.appendChild(extDrawer);
    body.append(topBar);

    let escapeDispatched = false;
    globalThis.window = globalThis;
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    globalThis.matchMedia = (q) => ({ matches: q.includes('max-width') });
    globalThis.document = {
        documentElement: docElement,
        body,
        activeElement: body,
        createElement: (tag) => new MiniElement(tag),
        getElementById: (id) => docElement.querySelector(`#${id}`),
        querySelector: (sel) => docElement.querySelector(sel),
        querySelectorAll: (sel) => docElement.querySelectorAll(sel),
        dispatchEvent: (evt) => {
            if (evt?.key === 'Escape') escapeDispatched = true;
            return true;
        },
    };

    return { makeEvent, body, extContent, wasEscapeDispatched: () => escapeDispatched };
}

test('manager + index lifecycle: top-bar mount/cleanup, host drawer auto-close, filter-safe folder collapse, string-UID bidirectional dirty, full-text jump & STReferencePanel cursor insertion', async () => {
    const { makeEvent, extContent, wasEscapeDispatched } = installMiniDOM();

    let folderLoads = 0;
    const folderPayload = {
        version: 2,
        folders: [{ id: 'f_collapsed', name: '折叠归档', collapsed: true }],
        assignments: { AlphaWorld: 'f_collapsed' },
        tags: { AlphaWorld: ['主线'] },
        uncategorizedCollapsed: false,
    };

    const worldsOnDisk = new Map([
        [
            'AlphaWorld',
            {
                name: 'AlphaWorld',
                entries: {
                    'uuid-str-1': {
                        uid: 'uuid-str-1',
                        key: ['圣剑'],
                        comment: '湖中剑设定',
                        content: '前缀文本—后缀文本',
                        order: 10,
                        position: 0,
                        disable: false,
                    },
                },
            },
        ],
        [
            'BetaWorld',
            {
                name: 'BetaWorld',
                entries: {
                    '0': {
                        uid: 0,
                        key: ['深渊'],
                        comment: '深渊法典',
                        content: '隐藏着特殊代码 SECRET_CODE_7788 的禁忌章节。',
                        order: 20,
                        displayIndex: 1,
                        position: 0,
                        disable: false,
                    },
                    '1': {
                        uid: 1,
                        key: ['序章'],
                        comment: '世界序章',
                        content: '排在自定义顺序首位的序章条目。',
                        order: 50,
                        displayIndex: 0,
                        position: 0,
                        disable: false,
                    },
                },
            },
        ],
    ]);

    const eventHandlers = new Map();
    const sharedExtensionSettings = {};
    globalThis.SillyTavern = {
        getContext: () => ({
            characters: [{ avatar: 'Arthur.png', name: '亚瑟王', data: { extensions: { world: 'AlphaWorld' } } }],
            tags: [],
            tagMap: {},
            extensionSettings: sharedExtensionSettings,
            powerUserSettings: {},
            groups: [],
            eventSource: {
                on(evt, fn) {
                    if (!eventHandlers.has(evt)) eventHandlers.set(evt, []);
                    eventHandlers.get(evt).push(fn);
                },
                removeListener(evt, fn) {
                    const arr = eventHandlers.get(evt) || [];
                    const i = arr.indexOf(fn);
                    if (i !== -1) arr.splice(i, 1);
                },
                emit(evt, ...args) {
                    for (const fn of [...(eventHandlers.get(evt) || [])]) {
                        fn(...args);
                    }
                },
            },
            eventTypes: {
                WORLDINFO_UPDATED: 'worldinfo_updated',
            },
            saveSettingsDebounced() {},
        }),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
        if (String(url).startsWith('user/files/_cl_lorebook_folders.json')) {
            folderLoads++;
            return { ok: true, status: 200, text: async () => JSON.stringify(folderPayload) };
        }
        const body = opts.body ? JSON.parse(opts.body) : {};
        if (url === 'api/worldinfo/list') {
            return { ok: true, json: async () => [...worldsOnDisk.keys()] };
        }
        if (url === 'api/worldinfo/get') {
            const w = worldsOnDisk.get(body.name);
            return w ? { ok: true, json: async () => structuredClone(w) } : { ok: false, status: 404 };
        }
        if (url === 'api/worldinfo/edit') {
            worldsOnDisk.set(body.name, structuredClone(body.data));
            return { ok: true };
        }
        if (url === 'api/chats/recent') {
            return { ok: true, json: async () => [] };
        }
        if (url === 'api/files/upload') {
            const decoded = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'));
            Object.assign(folderPayload, decoded);
            return { ok: true, status: 200 };
        }
        return { ok: true, json: async () => ({}) };
    };

    // Mock cross-plugin STReferencePanel contract (#11 Contract 1)
    let capturedRefCall = null;
    globalThis.STReferencePanel = {
        open(opts) {
            capturedRefCall = opts;
        },
    };

    try {
        const entryMod = await import('../index.js');
        await entryMod.onActivate();

        // Top-bar icon & Extension settings mounted
        assert.ok(document.getElementById('slm-topbar-btn'));
        assert.ok(document.getElementById('slm-settings'));
        assert.equal(typeof globalThis.STLorebookManager?.open, 'function');
        assert.equal(extContent.classList.contains('openDrawer'), true);

        // Open workbench from inside open Extensions drawer -> auto-closes host drawer WITHOUT synthetic Escape!
        document.getElementById('slm-setting-open').click();
        await new Promise(r => setTimeout(r, 30));
        assert.equal(globalThis.STLorebookManager.isOpen(), true);
        assert.equal(folderLoads, 1);
        assert.equal(extContent.classList.contains('openDrawer'), false, 'Opening workbench must close open SillyTavern drawers');
        assert.equal(wasEscapeDispatched(), false, 'Must NEVER dispatch synthetic Escape events');

        const wb = document.getElementById('slm-workbench');
        assert.ok(wb);
        assert.equal(wb.classList.contains('slm-hidden'), false);

        // Simulate active search filter -> selecting AlphaWorld inside collapsed folder MUST NOT mutate saved collapsed state!
        const searchInput = wb.querySelector('#slm-world-search');
        searchInput.value = 'Alpha';
        searchInput.dispatchEvent(makeEvent('input'));
        await new Promise(r => setTimeout(r, 180));

        const alphaRow = wb.querySelector('[data-action="select-world"][data-world="AlphaWorld"]');
        assert.ok(alphaRow, 'Filtered search shows AlphaWorld even inside collapsed folder');
        alphaRow.click();
        await new Promise(r => setTimeout(r, 30));

        // Mobile editor header exposes both Back-to-list and Close-workbench buttons (not hidden on mobile)
        const mobileBackBtn = wb.querySelector('[data-action="mobile-back"]');
        const editorCloseBtn = wb.querySelector('#slm-editor-pane [data-action="close-workbench"]');
        assert.ok(mobileBackBtn);
        assert.ok(editorCloseBtn);
        assert.equal(editorCloseBtn.classList.contains('slm-desktop-only'), false, 'Editor close button must remain available on mobile');

        assert.equal(
            folderPayload.folders[0].collapsed,
            true,
            'Selecting a world while search filter is active must NEVER clobber saved folder collapse state',
        );

        // Expand string-UID entry ("uuid-str-1") -> must not coerce to NaN!
        const toggleEntryBtn = wb.querySelector('[data-action="toggle-entry"][data-uid="uuid-str-1"]');
        assert.ok(toggleEntryBtn);
        toggleEntryBtn.click();

        const ta = wb.querySelector('textarea[data-field="content"][data-uid="uuid-str-1"]');
        assert.ok(ta, 'String-UID entry expanded and rendered content textarea');
        assert.equal(globalThis.STLorebookManager.isDirty(), false);

        // Edit content -> dirty becomes true; revert back to original -> dirty automatically clears back to false!
        const originalText = ta.value;
        ta.value = '临时修改内容';
        ta.dispatchEvent(makeEvent('input'));
        assert.equal(globalThis.STLorebookManager.isDirty(), true);

        ta.value = originalText;
        ta.dispatchEvent(makeEvent('input'));
        assert.equal(globalThis.STLorebookManager.isDirty(), false, 'Bidirectional dirty check clears when reverted');

        // Test [📎 插入引用] button integration with STReferencePanel
        ta.selectionStart = 5; // Right after "前缀文本—"
        ta.selectionEnd = 5;
        const insertRefBtn = wb.querySelector('[data-action="insert-reference"][data-uid="uuid-str-1"]');
        assert.ok(insertRefBtn, 'Insert Reference button rendered when STReferencePanel.open exists');
        insertRefBtn.click();

        assert.ok(capturedRefCall);
        assert.equal(capturedRefCall.tab, 'worlds');
        assert.equal(typeof capturedRefCall.onInsert, 'function');

        capturedRefCall.onInsert('<%= getwi(null, "BetaWorld") %>');
        assert.equal(ta.value, '前缀文本—<%= getwi(null, "BetaWorld") %>后缀文本');
        assert.equal(globalThis.STLorebookManager.isDirty(), true);

        // Save AlphaWorld via Ctrl+S
        wb.dispatchEvent(makeEvent('keydown', { key: 's', ctrlKey: true }));
        await new Promise(r => setTimeout(r, 30));
        assert.equal(globalThis.STLorebookManager.isDirty(), false);
        assert.equal(
            worldsOnDisk.get('AlphaWorld').entries['uuid-str-1'].content,
            '前缀文本—<%= getwi(null, "BetaWorld") %>后缀文本',
        );

        // Mode A Cross-Book Full-Text Search with /regex/ + jump-hit to BetaWorld entry #0
        const ftBtn = wb.querySelector('#slm-fulltext-toggle');
        ftBtn.click();
        searchInput.value = '/secret_code_\\d+/i';
        searchInput.dispatchEvent(makeEvent('input'));
        await new Promise(r => setTimeout(r, 220));

        const hitBtn = wb.querySelector('[data-action="jump-hit"][data-world="BetaWorld"][data-uid="0"]');
        assert.ok(hitBtn, 'Cross-book full-text regex search rendered matching entry hit under BetaWorld');
        hitBtn.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(wb.querySelector('#slm-world-title')?.textContent, 'BetaWorld');
        assert.ok(
            wb.querySelector('textarea[data-field="content"][data-uid="0"]'),
            'Clicking full-text hit jumped to BetaWorld and auto-expanded entry #0',
        );

        // Custom entry order + Plan A sort persistence + pointer drag & quick-move + live WORLDINFO_UPDATED sync
        const sortSelect = wb.querySelector('#slm-entry-sort');
        assert.ok(sortSelect);
        sortSelect.value = 'custom';
        sortSelect.dispatchEvent(makeEvent('change'));
        assert.equal(
            sharedExtensionSettings.st_lorebook_manager?.entrySort,
            'custom',
            'Plan A: entrySort persisted in plugin extensionSettings',
        );

        const getRenderedUids = () => wb.querySelectorAll('.slm-entry-card').map(c => c.dataset.uid);
        // BetaWorld has uid 1 (displayIndex: 0) before uid 0 (displayIndex: 1) in custom order
        assert.deepEqual(getRenderedUids(), ['1', '0']);
        assert.ok(wb.querySelector('[data-drag-handle="1"]'), 'Custom sort renders drag handles');

        // Simulate pointer drag: drag uid '0' above uid '1'
        const editorPane = wb.querySelector('#slm-editor-pane');
        const cards = wb.querySelectorAll('.slm-entry-card');
        cards[0].getBoundingClientRect = () => ({ top: 100, bottom: 150, height: 50 });
        cards[1].getBoundingClientRect = () => ({ top: 160, bottom: 210, height: 50 });

        const dragHandle0 = wb.querySelector('[data-drag-handle="0"]');
        dragHandle0.dispatchEvent(makeEvent('pointerdown', { pointerId: 1, button: 0, clientY: 180 }));
        editorPane.dispatchEvent(makeEvent('pointermove', { pointerId: 1, clientY: 105 }));
        editorPane.dispatchEvent(makeEvent('pointerup', { pointerId: 1, clientY: 105 }));

        assert.deepEqual(getRenderedUids(), ['0', '1'], 'Pointer drag reordered entry #0 above entry #1');
        assert.equal(globalThis.STLorebookManager.isDirty(), true);

        // Dragging / moving back to original custom order ['1', '0'] clears dirty back to false!
        const moveDownBtn0 = wb.querySelector('[data-action="move-entry-down"][data-uid="0"]');
        assert.ok(moveDownBtn0);
        moveDownBtn0.click();
        assert.deepEqual(getRenderedUids(), ['1', '0']);
        assert.equal(globalThis.STLorebookManager.isDirty(), false, 'Reverting custom order back to saved state clears dirty');

        // Move #0 up again and save -> persists displayIndex to disk
        wb.querySelector('[data-action="move-entry-up"][data-uid="0"]').click();
        assert.deepEqual(getRenderedUids(), ['0', '1']);
        wb.dispatchEvent(makeEvent('keydown', { key: 's', ctrlKey: true }));
        await new Promise(r => setTimeout(r, 30));
        assert.equal(globalThis.STLorebookManager.isDirty(), false);
        assert.equal(worldsOnDisk.get('BetaWorld').entries['0'].displayIndex, 0);
        assert.equal(worldsOnDisk.get('BetaWorld').entries['1'].displayIndex, 1);

        // Simulate external SillyTavern native World Info manager dragging #1 back above #0 and emitting WORLDINFO_UPDATED
        const externallyReordered = structuredClone(worldsOnDisk.get('BetaWorld'));
        externallyReordered.entries['1'].displayIndex = 0;
        externallyReordered.entries['0'].displayIndex = 1;
        worldsOnDisk.set('BetaWorld', externallyReordered);
        globalThis.SillyTavern.getContext().eventSource.emit('worldinfo_updated', 'BetaWorld', externallyReordered);
        await new Promise(r => setTimeout(r, 30));
        assert.deepEqual(
            getRenderedUids(),
            ['1', '0'],
            'External WORLDINFO_UPDATED from SillyTavern built-in editor hot-reorders open clean workbench in real time',
        );

        // Keyword pill input regression tests:
        // 1) Typing (input/change) must not corrupt entry.key array or break entry collapse
        // 2) Enter / ',' / '，' / paste appends without clearing existing tags; regex commas stay intact
        // 3) Deleting pills via × and Backspace works all the way down to 0 tags (last tag removable)
        // 4) Ctrl+S flushes uncommitted pill input text before saving
        const card0 = wb.querySelector('.slm-entry-card[data-uid="0"]');
        assert.ok(card0, 'BetaWorld entry #0 card is rendered');
        const keyInput = card0.querySelector('.slm-pill-input[data-field="key"]');
        assert.ok(keyInput, 'Entry #0 primary key pill input is rendered');

        // BetaWorld entry #0 starts with ['深渊']
        const getKeyPills = () => wb.querySelector('.slm-entry-card[data-uid="0"]')
            .querySelectorAll('.slm-pill-box[data-pill-box="key"] .slm-pill span')
            .map(s => s.textContent);
        assert.deepEqual(getKeyPills(), ['深渊']);

        // Simulate typing into pill input (fires input + change) then pressing Enter -> preserves '深渊'
        keyInput.value = 'moon';
        keyInput.dispatchEvent(makeEvent('input'));
        keyInput.dispatchEvent(makeEvent('change'));
        keyInput.dispatchEvent(makeEvent('keydown', { key: 'Enter' }));
        assert.deepEqual(getKeyPills(), ['深渊', 'moon'], 'Enter appends new tag without clearing existing tags');

        // Simulate comma & Chinese full-width comma commit
        keyInput.value = 'sun';
        keyInput.dispatchEvent(makeEvent('input'));
        keyInput.dispatchEvent(makeEvent('keydown', { key: ',' }));
        keyInput.value = 'comet';
        keyInput.dispatchEvent(makeEvent('input'));
        keyInput.dispatchEvent(makeEvent('keydown', { key: '，' }));
        assert.deepEqual(getKeyPills(), ['深渊', 'moon', 'sun', 'comet']);

        // Regex with quantifier comma must not split prematurely on ','
        keyInput.value = '/foo{1';
        keyInput.dispatchEvent(makeEvent('keydown', { key: ',' }));
        assert.deepEqual(getKeyPills(), ['深渊', 'moon', 'sun', 'comet'], 'Comma inside unclosed regex does not commit early');
        keyInput.value = '/foo{1,3}/i';
        keyInput.dispatchEvent(makeEvent('keydown', { key: 'Enter' }));
        assert.deepEqual(getKeyPills(), ['深渊', 'moon', 'sun', 'comet', '/foo{1,3}/i']);

        // Paste batch comma-separated keywords
        keyInput.dispatchEvent(makeEvent('paste', {
            clipboardData: { getData: () => 'nova, nebula' },
        }));
        assert.deepEqual(getKeyPills(), ['深渊', 'moon', 'sun', 'comet', '/foo{1,3}/i', 'nova', 'nebula']);

        // Collapse and re-expand entry #0 after modifying keywords (must not throw or stick open)
        wb.querySelector('[data-action="toggle-entry"][data-uid="0"]').click();
        assert.equal(wb.querySelector('.slm-entry-card[data-uid="0"] .slm-entry-body'), null, 'Entry collapses cleanly after keyword edits');
        wb.querySelector('[data-action="toggle-entry"][data-uid="0"]').click();
        assert.ok(wb.querySelector('.slm-entry-card[data-uid="0"] .slm-entry-body'), 'Entry re-expands cleanly');

        // Delete pills via × and Backspace all the way down to 0 (last remaining tag is removable)
        while (getKeyPills().length > 1) {
            wb.querySelector('.slm-entry-card[data-uid="0"] .slm-pill-box[data-pill-box="key"] .slm-pill-x').click();
        }
        assert.equal(getKeyPills().length, 1, 'Down to last remaining tag');
        // Remove the very last remaining tag via ×
        wb.querySelector('.slm-entry-card[data-uid="0"] .slm-pill-box[data-pill-box="key"] .slm-pill-x').click();
        assert.deepEqual(getKeyPills(), [], 'Last remaining tag can be removed via ×');

        // Re-add 1 tag and remove the last remaining tag via Backspace
        const keyInputAfter = wb.querySelector('.slm-entry-card[data-uid="0"] .slm-pill-input[data-field="key"]');
        keyInputAfter.value = 'only-one';
        keyInputAfter.dispatchEvent(makeEvent('input'));
        keyInputAfter.dispatchEvent(makeEvent('keydown', { key: 'Enter' }));
        assert.deepEqual(getKeyPills(), ['only-one']);
        keyInputAfter.dispatchEvent(makeEvent('keydown', { key: 'Backspace' }));
        assert.deepEqual(getKeyPills(), [], 'Last remaining tag can be removed via Backspace');

        // Uncommitted text in pill input is flushed automatically on Ctrl+S
        keyInputAfter.value = '深渊2';
        keyInputAfter.dispatchEvent(makeEvent('input'));
        wb.dispatchEvent(makeEvent('keydown', { key: 's', ctrlKey: true }));
        await new Promise(r => setTimeout(r, 30));
        assert.deepEqual(worldsOnDisk.get('BetaWorld').entries['0'].key, ['深渊2'], 'Ctrl+S flushes pending pill input and saves');

        // Sidebar batch world selection + search filter + select-all + inline new folder batch move
        const batchToggle = wb.querySelector('#slm-world-batch-toggle');
        assert.ok(batchToggle, 'Sidebar batch toggle button is rendered');
        batchToggle.click();
        assert.equal(batchToggle.getAttribute('aria-pressed'), 'true', 'Batch mode toggled on');
        const worldBatchBar = wb.querySelector('#slm-world-batch-bar');
        assert.ok(worldBatchBar && !worldBatchBar.classList.contains('slm-hidden'), 'World batch bar is visible');

        // Filter to BetaWorld, click "全选当前", then move to a newly created folder inline
        const worldSearchInput = wb.querySelector('#slm-world-search');
        worldSearchInput.value = 'Beta';
        worldSearchInput.dispatchEvent(makeEvent('input'));
        await new Promise(r => setTimeout(r, 20));

        wb.querySelector('[data-action="select-all-worlds"]').click();
        assert.equal(worldBatchBar.querySelector('strong')?.textContent, '1', 'Select-all selects currently filtered world(s)');
        assert.match(worldBatchBar.textContent, /取消全选/, 'Select-all button switches to deselect label');

        const batchMovePromise = (async () => {
            wb.querySelector('[data-action="batch-move-worlds"]').click();
        })();
        await new Promise(r => setTimeout(r, 20));

        const moveSelect = document.body.querySelector('#slm-move-folder-select');
        assert.ok(moveSelect, 'Batch move folder dialog opened');
        moveSelect.value = '__slm_create_new_folder__';
        moveSelect.dispatchEvent(makeEvent('change'));
        const newFolderInput = document.body.querySelector('#slm-move-new-folder-input');
        assert.ok(newFolderInput, 'Inline new folder input shown');
        newFolderInput.value = '批量新建分类';
        const confirmMoveBtn = document.body.querySelector('.slm-modal-footer .slm-btn-primary');
        assert.ok(confirmMoveBtn, 'Confirm batch move button present');
        confirmMoveBtn.click();
        await batchMovePromise;
        await new Promise(r => setTimeout(r, 40));

        // Clear search and verify new folder exists containing BetaWorld
        worldSearchInput.value = '';
        worldSearchInput.dispatchEvent(makeEvent('input'));
        await new Promise(r => setTimeout(r, 20));
        assert.match(wb.querySelector('#slm-world-list').textContent, /批量新建分类/, 'Newly created folder appears in sidebar');
        batchToggle.click();
        assert.equal(batchToggle.getAttribute('aria-pressed'), 'false', 'Batch mode exits cleanly');

        // Lifecycle cleanup on onDisable() + clean re-mount on onEnable()
        await entryMod.onDisable();
        assert.equal(document.getElementById('slm-topbar-btn'), null);
        assert.equal(document.getElementById('slm-settings'), null);
        assert.equal(document.getElementById('slm-workbench'), null);
        assert.equal(globalThis.STLorebookManager, undefined);

        await entryMod.onEnable();
        assert.ok(document.getElementById('slm-topbar-btn'));
        assert.ok(document.getElementById('slm-settings'));
        assert.equal(typeof globalThis.STLorebookManager?.open, 'function');
        await entryMod.onDisable();
    } finally {
        globalThis.fetch = origFetch;
        delete globalThis.STReferencePanel;
        delete globalThis.SillyTavern;
    }
});
