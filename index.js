// ST-Lorebook-Manager v1.0.0 — Entry Point & SillyTavern Lifecycle Integration
// Pure native DOM extension (zero iframe, zero build step, full lifecycle cleanup).

import { createAdapter } from './src/adapter.js';
import { createAdapterFolderStore } from './src/folders.js';
import { createLorebookManager } from './src/manager.js';

export const VERSION = '1.0.0';

let runtime = null;
let hookTriggered = false;

function syncTopBarIconState(isOpen) {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('slm-topbar-btn');
    const icon = document.getElementById('slm-topbar-icon');
    if (btn) {
        btn.classList.toggle('slm-topbar-open', Boolean(isOpen));
    }
    if (icon) {
        icon.classList.toggle('openIcon', Boolean(isOpen));
        icon.classList.toggle('closedIcon', !isOpen);
        icon.title = isOpen ? '关闭世界书管理' : '打开世界书管理';
    }
}

function mountTopBarButton({ adapter, manager }) {
    if (typeof document === 'undefined') return true;
    const settings = adapter.getSettings();
    const existing = document.getElementById('slm-topbar-btn');

    if (settings.showTopBarButton === false) {
        existing?.remove();
        return true;
    }

    if (existing) {
        syncTopBarIconState(manager.isOpen());
        return true;
    }

    const holder = document.getElementById('top-settings-holder') || document.getElementById('top-bar');
    if (!holder) return false;

    const drawer = document.createElement('div');
    drawer.id = 'slm-topbar-btn';
    drawer.className = 'drawer slm-topbar-drawer';
    drawer.innerHTML = `
        <div class="drawer-toggle drawer-header">
            <div id="slm-topbar-icon" class="drawer-icon fa-solid fa-book-atlas fa-fw closedIcon" role="button" tabindex="0" title="打开世界书管理" aria-label="世界书管理"></div>
        </div>
    `;

    const handleToggle = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (manager.isOpen()) {
            manager.close();
        } else {
            manager.open();
        }
    };

    drawer.addEventListener('click', handleToggle);
    drawer.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            handleToggle(e);
        }
    });

    const worldInfoDrawer = document.getElementById('WorldInfo');
    const rightNav = document.getElementById('rightNavHolder');
    if (worldInfoDrawer && worldInfoDrawer.parentElement === holder) {
        worldInfoDrawer.after(drawer);
    } else if (rightNav && rightNav.parentElement === holder) {
        rightNav.after(drawer);
    } else {
        holder.appendChild(drawer);
    }

    syncTopBarIconState(manager.isOpen());
    return true;
}

function mountExtensionSettings({ adapter, manager }) {
    if (typeof document === 'undefined') return true;
    if (document.getElementById('slm-settings')) return true;

    const container = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!container) return false;

    const settings = adapter.getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'slm-settings';
    wrapper.className = 'slm-settings-card extension_container';
    wrapper.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>世界书管理 · Lorebook Manager</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content slm-settings-body">
                <label class="checkbox_label slm-settings-check" for="slm-setting-topbar">
                    <input type="checkbox" id="slm-setting-topbar" ${settings.showTopBarButton !== false ? 'checked' : ''}>
                    <span>显示顶栏入口图标</span>
                </label>
                <div class="slm-settings-actions">
                    <button type="button" id="slm-setting-open" class="menu_button menu_button_icon slm-settings-open-btn">
                        <i class="fa-solid fa-book-atlas"></i>
                        <span>打开世界书管理</span>
                    </button>
                </div>
                <div class="slm-settings-note">
                    纯原生双栏世界书工作台，支持全局/主书/附加/单聊四维绑定、文件夹与标签分类、跨书全文正则检索与条目批量迁移。
                </div>
            </div>
        </div>
    `;

    const topBarCheck = wrapper.querySelector('#slm-setting-topbar');
    topBarCheck?.addEventListener('change', () => {
        adapter.updateSettings({ showTopBarButton: topBarCheck.checked });
        mountTopBarButton({ adapter, manager });
    });

    const openBtn = wrapper.querySelector('#slm-setting-open');
    openBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        manager.open();
    });

    container.appendChild(wrapper);
    return true;
}

function startRuntime() {
    if (runtime) return runtime;

    const adapter = createAdapter();
    const folderStore = createAdapterFolderStore(adapter);
    const manager = createLorebookManager({
        adapter,
        folderStore,
        onOpenChange: syncTopBarIconState,
    });

    let mountObserver = null;
    const tryMountHosts = () => {
        const topOk = mountTopBarButton({ adapter, manager });
        const setOk = mountExtensionSettings({ adapter, manager });
        if (topOk && setOk && mountObserver) {
            mountObserver.disconnect();
            mountObserver = null;
        }
    };

    tryMountHosts();

    if (
        typeof MutationObserver === 'function'
        && typeof document !== 'undefined'
        && document.body
        && (!document.getElementById('slm-settings') || (adapter.getSettings().showTopBarButton !== false && !document.getElementById('slm-topbar-btn')))
    ) {
        mountObserver = new MutationObserver(() => tryMountHosts());
        mountObserver.observe(document.body, { childList: true, subtree: true });
    }

    const onBeforeUnload = (e) => {
        if (manager.isDirty()) {
            e.preventDefault();
            e.returnValue = '';
        }
    };

    if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('beforeunload', onBeforeUnload);
    }

    const unsubAppReady = adapter.onEvent('APP_READY', () => {
        tryMountHosts();
    });

    globalThis.STLorebookManager = {
        version: VERSION,
        open: (options = {}) => manager.open(options),
        close: (options = {}) => manager.close(options),
        toggle: () => (manager.isOpen() ? manager.close() : manager.open()),
        isOpen: () => manager.isOpen(),
        isDirty: () => manager.isDirty(),
    };

    runtime = {
        adapter,
        folderStore,
        manager,
        cleanup() {
            if (mountObserver) {
                mountObserver.disconnect();
                mountObserver = null;
            }
            try { unsubAppReady(); } catch { /* ignore */ }
            if (typeof globalThis.removeEventListener === 'function') {
                globalThis.removeEventListener('beforeunload', onBeforeUnload);
            }
            manager.dispose();
            if (typeof document !== 'undefined') {
                document.getElementById('slm-topbar-btn')?.remove();
                document.getElementById('slm-settings')?.remove();
            }
            if (globalThis.STLorebookManager) {
                delete globalThis.STLorebookManager;
            }
        },
    };

    return runtime;
}

export async function onActivate() {
    hookTriggered = true;
    startRuntime();
}

export async function onEnable() {
    hookTriggered = true;
    startRuntime();
}

export async function onDisable() {
    hookTriggered = true;
    if (runtime) {
        runtime.cleanup();
        runtime = null;
    }
}

// Backward-compatible auto-activation for older SillyTavern 1.13.x clients that import
// `js` directly without invoking `manifest.hooks.activate`. Skipped in Node test runners
// or when a lifecycle hook (`onActivate` / `onDisable`) has already been called.
if (typeof globalThis.window !== 'undefined' && typeof globalThis.document !== 'undefined') {
    queueMicrotask(() => {
        if (!hookTriggered && typeof globalThis.SillyTavern?.getContext === 'function') {
            onActivate();
        }
    });
}
