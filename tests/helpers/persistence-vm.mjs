// Full-script VM harnesses for persistence, settings, statusbar, shortcuts,
// and update-card tests. Loads the REAL production renderer scripts in
// renderer.html order (no regex/indexOf slicing) with deterministic DOM,
// timer, and IPC boundaries.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
    loadVm,
    wiredTab,
    wiredSplitTab,
    armFocusWindow,
    TimerQueue,
    RealTerm,
    realEscHtml,
    realEscAttr,
    waitUntil,
    drainMicrotasks,
} from './renderer-vm.mjs';

export {
    realEscHtml,
    realEscAttr,
    waitUntil,
    drainMicrotasks,
    wiredTab,
    wiredSplitTab,
    armFocusWindow,
    TimerQueue,
    RealTerm,
};

const readRenderer = (file) => readFileSync(new URL(`../../src/renderer/${file}`, import.meta.url), 'utf8');

// Exact subset of renderer.html script order needed for persistence, settings,
// statusbar, shortcut registry, update card, and before-quit / saveConfig flows.
const PERSISTENCE_SCRIPTS = [
    'icons.js',
    'utils.js',
    'state.js',
    'shortcut-utils.js',
    'sftp-transfer-guard.js',
    'update-utils.js',
    'tab-serialize.js',
    'restore-content.js',
    'color-utils.js',
    'font-governance.js',
    'split.js',
    'settings-dropdown.js',
    'settings.js',
    'shortcuts.js',
    'main.js',
];

function classSet(str) {
    return new Set(String(str || '').split(/\s+/).filter(Boolean));
}

function camelCaseAttr(name) {
    return String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

// Parse one simple compound selector: optional tag, optional #id, any .class,
// and any [attr] / [attr="val"] / [attr*="val"] filters.
function matchesCompound(el, compound) {
    if (!el || !el.tagName) return false;
    let rest = String(compound || '').trim();
    if (!rest) return false;

    const attrFilters = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:(\*?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, attr, op, dq, sq, raw) => {
        attrFilters.push({ attr, op: op || null, val: dq ?? sq ?? raw ?? '' });
        return '';
    });

    const idMatches = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
        idMatches.push(id);
        return '';
    });

    const classMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
        classMatches.push(cls);
        return '';
    });

    const tag = rest.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    for (const id of idMatches) {
        if (el.id !== id) return false;
    }
    if (classMatches.length > 0) {
        const cs = classSet(el.className);
        if (!classMatches.every(c => cs.has(c))) return false;
    }
    for (const { attr, op, val } of attrFilters) {
        const actual = el.getAttribute ? el.getAttribute(attr) : null;
        if (actual === null) return false;
        if (op === '=' && actual !== val) return false;
        if (op === '*=' && !actual.includes(val)) return false;
    }
    return true;
}

function matchesChain(el, parts) {
    if (!parts.length || !matchesCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchesCompound(cur, parts[i])) {
            cur = cur.parentElement;
        }
        if (!cur) return false;
        cur = cur.parentElement;
    }
    return true;
}

function queryAll(root, selector) {
    const groups = String(selector || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!groups.length) return [];
    const chains = groups.map(g => g.split(/\s+/).filter(Boolean));
    const out = [];
    const seen = new Set();
    const walk = (node) => {
        for (const child of node.children) {
            for (const chain of chains) {
                if (!seen.has(child) && matchesChain(child, chain)) {
                    seen.add(child);
                    out.push(child);
                    break;
                }
            }
            walk(child);
        }
    };
    walk(root);
    return out;
}

function findById(root, id) {
    if (root.id === id) return root;
    for (const c of root.children) {
        const hit = findById(c, id);
        if (hit) return hit;
    }
    return null;
}

function createFakeDom(inputs = {}) {
    const docListeners = new Map();
    const mkEl = (tag = 'div', over = {}) => {
        const upperTag = String(tag || 'div').toUpperCase();
        const attrs = new Map();
        const styleProps = new Map();
        const listeners = new Map();
        let _innerHTML = '';
        let _value = '';
        let _valueTouched = false;
        let _selectedIndex = -1;
        let _text;

        const style = {
            _props: styleProps,
            display: '',
            color: '',
            background: '',
            fontFamily: '',
            transform: '',
            setProperty(k, v) { styleProps.set(String(k), String(v)); },
            getPropertyValue(k) { return styleProps.get(String(k)) || ''; },
        };

        const el = {
            tagName: upperTag,
            nodeType: 1,
            style,
            dataset: {},
            children: [],
            parentElement: null,
            className: '',
            id: '',
            textContent: '',
            disabled: false,
            offsetParent: {},
            get parentNode() { return this.parentElement; },
            get innerHTML() { return _innerHTML; },
            set innerHTML(v) {
                _innerHTML = String(v);
                if (_innerHTML === '') {
                    for (const c of this.children) c.parentElement = null;
                    this.children.length = 0;
                    if (upperTag === 'SELECT') {
                        this.options.length = 0;
                        _value = '';
                        _valueTouched = false;
                        _selectedIndex = -1;
                    }
                }
            },
            setAttribute(k, v) {
                const s = String(v);
                attrs.set(k, s);
                if (k === 'id') this.id = s;
                if (k.startsWith('data-')) this.dataset[camelCaseAttr(k.slice(5))] = s;
            },
            getAttribute(k) {
                if (k === 'id' && this.id) return this.id;
                return attrs.has(k) ? attrs.get(k) : null;
            },
            removeAttribute(k) {
                attrs.delete(k);
                if (k === 'id') this.id = '';
                if (k.startsWith('data-')) delete this.dataset[camelCaseAttr(k.slice(5))];
            },
            hasAttribute(k) {
                return (k === 'id' && Boolean(this.id)) || attrs.has(k);
            },
            appendChild(c) {
                if (c.parentElement) {
                    const i = c.parentElement.children.indexOf(c);
                    if (i >= 0) c.parentElement.children.splice(i, 1);
                }
                c.parentElement = this;
                this.children.push(c);
                if (upperTag === 'SELECT') {
                    c.index = this.options.length;
                    this.options.push(c);
                    if (this.options.length === 1 && !_valueTouched) {
                        _value = String(c.value ?? '');
                        _selectedIndex = 0;
                        c.selected = true;
                    }
                }
                return c;
            },
            prepend(c) {
                if (c.parentElement) {
                    const i = c.parentElement.children.indexOf(c);
                    if (i >= 0) c.parentElement.children.splice(i, 1);
                }
                c.parentElement = this;
                this.children.unshift(c);
                return c;
            },
            insertBefore(c, ref) {
                if (c.parentElement) {
                    const i = c.parentElement.children.indexOf(c);
                    if (i >= 0) c.parentElement.children.splice(i, 1);
                }
                c.parentElement = this;
                const at = ref ? this.children.indexOf(ref) : -1;
                if (at >= 0) this.children.splice(at, 0, c);
                else this.children.push(c);
                return c;
            },
            remove() {
                if (this.parentElement) {
                    const i = this.parentElement.children.indexOf(this);
                    if (i >= 0) this.parentElement.children.splice(i, 1);
                }
                this.parentElement = null;
            },
            replaceWith(node) {
                const p = this.parentElement;
                if (!p) return;
                const i = p.children.indexOf(this);
                if (i >= 0) p.children.splice(i, 1, node);
                else p.children.push(node);
                node.parentElement = p;
                this.parentElement = null;
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            removeEventListener(type, fn) {
                const l = listeners.get(type) || [];
                const i = l.indexOf(fn);
                if (i >= 0) l.splice(i, 1);
            },
            dispatch(type, ev = { type, preventDefault() {}, stopPropagation() {} }) {
                (listeners.get(type) || []).slice().forEach(fn => fn(ev));
                const h = this['on' + type];
                if (typeof h === 'function') h(ev);
            },
            dispatchEvent(ev) {
                this.dispatch(ev?.type, ev);
                return true;
            },
            click() {
                this.dispatch('click', { type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
            },
            querySelector(sel) { return queryAll(this, sel)[0] || null; },
            querySelectorAll(sel) { return queryAll(this, sel); },
            matches(sel) {
                return String(sel || '').split(',').map(s => s.trim()).filter(Boolean).some(s => matchesCompound(this, s));
            },
            contains(n) {
                let cur = n;
                while (cur) { if (cur === this) return true; cur = cur.parentElement; }
                return false;
            },
            closest(sel) {
                const groups = String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
                let cur = this;
                while (cur) {
                    if (groups.some(g => matchesCompound(cur, g))) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
            getBoundingClientRect() {
                return { left: 0, top: 0, right: 100, bottom: 24, width: 100, height: 24 };
            },
            getClientRects() {
                return this.style.display === 'none' ? [] : [this.getBoundingClientRect()];
            },
            focus() { doc.activeElement = this; },
            blur() { if (doc.activeElement === this) doc.activeElement = doc.body; },
            select() {},
            setSelectionRange() {},
            scrollIntoView() {},
        };

        el.classList = {
            add: (...cs) => { const s = classSet(el.className); cs.forEach(c => s.add(c)); el.className = [...s].join(' '); },
            remove: (...cs) => { const s = classSet(el.className); cs.forEach(c => s.delete(c)); el.className = [...s].join(' '); },
            toggle: (c, force) => {
                const s = classSet(el.className);
                const on = force === undefined ? !s.has(c) : !!force;
                on ? s.add(c) : s.delete(c);
                el.className = [...s].join(' ');
                return on;
            },
            contains: (c) => classSet(el.className).has(c),
        };

        if (upperTag === 'SELECT') {
            el.options = [];
            Object.defineProperty(el, 'value', {
                get() { return _value; },
                set(v) {
                    _value = v === undefined || v === null ? '' : String(v);
                    _valueTouched = true;
                    const idx = el.options.findIndex(o => String(o.value ?? '') === _value);
                    _selectedIndex = idx;
                    el.options.forEach((o, i) => { o.selected = i === idx; });
                },
            });
            Object.defineProperty(el, 'selectedIndex', {
                get() { return _selectedIndex; },
                set(idx) {
                    _selectedIndex = idx;
                    if (idx >= 0 && idx < el.options.length) {
                        _value = String(el.options[idx].value ?? '');
                        _valueTouched = true;
                    }
                    el.options.forEach((o, i) => { o.selected = i === idx; });
                },
            });
        } else if (upperTag === 'OPTION') {
            el.value = '';
            el.selected = false;
            Object.defineProperty(el, 'text', {
                get() { return _text !== undefined ? _text : el.textContent; },
                set(v) { _text = String(v); el.textContent = String(v); },
            });
        }

        Object.assign(el, over);
        return el;
    };

    const documentElement = mkEl('html');
    const body = mkEl('body');
    documentElement.appendChild(body);

    const winEl = mkEl('div', { className: 'window' });
    const tabbar = mkEl('div', { id: 'tabbar' });
    const settingsPane = mkEl('div', { id: 'settings-pane' });
    const shortcutsTable = mkEl('table', { id: 'shortcuts-table' });
    settingsPane.appendChild(shortcutsTable);

    // Update-card DOM nodes (settings -> About page)
    const updateDesc = mkEl('div', { id: 'update-check-desc', textContent: '从 GitHub Releases 检查新版本' });
    const btnUpdateDownload = mkEl('button', { id: 'btn-update-download', textContent: '下载更新' });
    btnUpdateDownload.style.display = 'none';
    const btnUpdateApply = mkEl('button', { id: 'btn-update-apply', textContent: '重启并安装' });
    btnUpdateApply.style.display = 'none';
    const btnCheckUpdate = mkEl('button', { id: 'btn-check-update', textContent: '检查更新' });
    const updateReleaseNotes = mkEl('div', { id: 'update-release-notes' });
    updateReleaseNotes.style.display = 'none';
    const updateNotesLink = mkEl('a', { textContent: '查看发布说明' });
    updateReleaseNotes.appendChild(updateNotesLink);
    settingsPane.appendChild(updateDesc);
    settingsPane.appendChild(btnUpdateDownload);
    settingsPane.appendChild(btnUpdateApply);
    settingsPane.appendChild(btnCheckUpdate);
    settingsPane.appendChild(updateReleaseNotes);

    winEl.appendChild(tabbar);
    winEl.appendChild(settingsPane);
    body.appendChild(winEl);

    // Shared confirm dialog & toast DOM nodes used by utils.js
    const confirmOverlay = mkEl('div', { id: 'overlay-confirm', className: 'overlay' });
    confirmOverlay.appendChild(mkEl('div', { className: 'overlay-backdrop' }));
    confirmOverlay.appendChild(mkEl('div', { id: 'confirm-msg' }));
    const confirmOk = mkEl('button', { id: 'confirm-ok', textContent: '删除' });
    const confirmCancel = mkEl('button', { id: 'confirm-cancel', textContent: '取消' });
    confirmOverlay.appendChild(confirmOk);
    confirmOverlay.appendChild(confirmCancel);
    body.appendChild(confirmOverlay);
    body.appendChild(mkEl('div', { id: 'toast', className: 'toast' }));

    for (const [id, value] of Object.entries(inputs)) {
        const inputEl = mkEl('input', { id, value: value === undefined || value === null ? '' : String(value) });
        settingsPane.appendChild(inputEl);
    }

    const doc = {
        documentElement,
        body,
        activeElement: body,
        fonts: { load: () => Promise.resolve([]), add() {} },
        getElementById: (id) => findById(documentElement, id),
        createElement: (tag) => mkEl(tag),
        querySelector: (sel) => queryAll(documentElement, sel)[0] || null,
        querySelectorAll: (sel) => queryAll(documentElement, sel),
        addEventListener(type, fn, capture) {
            const key = type + (capture ? ':c' : ':b');
            if (!docListeners.has(key)) docListeners.set(key, []);
            docListeners.get(key).push(fn);
        },
        removeEventListener(type, fn, capture) {
            const key = type + (capture ? ':c' : ':b');
            const l = docListeners.get(key) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        },
    };

    return {
        doc,
        docListeners,
        elements: {
            windowEl: winEl,
            tabbar,
            settingsPane,
            shortcutsTable,
            updateDesc,
            btnUpdateDownload,
            btnUpdateApply,
            btnCheckUpdate,
            updateReleaseNotes,
            updateNotesLink,
            confirmOverlay,
            confirmOk,
            confirmCancel,
            toast: findById(documentElement, 'toast'),
        },
    };
}

// Create a VM running the full persistence/settings/shortcuts/update-card/main
// scripts without regex or indexOf slicing.
export function loadPersistenceVm({
    invoke = () => Promise.resolve(),
    initialSettings = null,
    tabs = [],
    closingTabs = new Set(),
    restored = true,
    profiles = [],
    sshProfiles = [],
    inputs = {},
    autoBoot = false,
} = {}) {
    const tq = new TimerQueue();
    const intervals = new Map();
    let intervalSeq = 0;
    const calls = [];
    const sent = [];
    const toasts = [];
    const confirmations = [];
    const descriptions = [];
    const errors = [];
    const warnings = [];
    const ipcHandlers = new Map();
    const windowListeners = new Map();

    const { doc, docListeners, elements } = createFakeDom(inputs);

    const safeInvoke = (command, payload) => {
        try {
            return Promise.resolve(invoke(command, payload));
        } catch (err) {
            return Promise.reject(err);
        }
    };

    // Boot-time invoke holds get-data-dir-info pending unless autoBoot is true
    // so main.js's startup IIFE does not overwrite test-staged _settingsConfig
    // or TabManager.tabs after load.
    let activeInvoke = (command, payload) => {
        if (!autoBoot) {
            if (command === 'renderer-ready') return Promise.resolve();
            if (command === 'get-data-dir-info') return new Promise(() => {});
        }
        calls.push({ command, payload });
        return safeInvoke(command, payload);
    };

    const ipcTarget = {
        send: (command, payload) => sent.push({ command, payload }),
        invoke: (command, payload) => activeInvoke(command, payload),
        on(ch, fn) {
            if (!ipcHandlers.has(ch)) ipcHandlers.set(ch, []);
            ipcHandlers.get(ch).push(fn);
        },
        once(ch, fn) {
            const wrapped = (...args) => {
                ipcTarget.removeListener(ch, wrapped);
                fn(...args);
            };
            ipcTarget.on(ch, wrapped);
        },
        removeListener(ch, fn) {
            const l = ipcHandlers.get(ch) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        },
    };
    let currentIpc = ipcTarget;
    const ipcProxy = new Proxy(ipcTarget, {
        get(_target, prop) { return currentIpc[prop]; },
        set(_target, prop, val) { currentIpc[prop] = val; return true; },
    });

    const nodeModules = {
        electron: { ipcRenderer: ipcProxy, webUtils: { getPathForFile: () => '' } },
        fs: {
            existsSync: () => false,
            readFileSync: () => '',
            writeFileSync() {},
        },
        path: path.posix,
        '@xterm/xterm': { Terminal: RealTerm },
        '@xterm/addon-fit': { FitAddon: class {} },
        '@xterm/addon-webgl': { WebglAddon: class {} },
        '@xterm/addon-search': { SearchAddon: class {} },
        '@xterm/addon-clipboard': { ClipboardAddon: class {} },
        '@xterm/addon-web-links': { WebLinksAddon: class {} },
    };

    const ctx = {
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error: (...args) => errors.push(args),
        },
        URL,
        Event: class Event {
            constructor(type) { this.type = type; }
        },
        performance,
        process: {
            env: { APPDATA: '/synthetic-zterm-appdata', HOME: '/synthetic-zterm-home' },
            platform: 'win32',
        },
        setTimeout: (fn, d) => tq.setTimeout(fn, d),
        clearTimeout: (id) => tq.clearTimeout(id),
        setInterval: (fn, ms) => {
            const id = ++intervalSeq;
            intervals.set(id, { id, fn, ms: Number(ms) || 0 });
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
        queueMicrotask: (fn) => queueMicrotask(fn),
        requestAnimationFrame: (fn) => { if (typeof fn === 'function') fn(0); return 0; },
        cancelAnimationFrame() {},
        MutationObserver: class {
            constructor(cb) { this._cb = cb; }
            observe() {}
            disconnect() {}
        },
        ResizeObserver: class { observe() {} disconnect() {} },
        getComputedStyle: (el) => ({
            transform: el?.style?.transform || 'none',
            getPropertyValue: (k) => (el?.style?._props?.get(k) || ''),
        }),
        document: doc,
        require: (name) => nodeModules[name] || {},
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const l = windowListeners.get(type) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        },
        TabManager: {
            tabs,
            _closingTabs: closingTabs,
            _restored: restored,
            _counter: 1,
            profiles,
            sshProfiles,
            activeId: null,
            render() {},
            init() {},
            getActive() { return null; },
            switchTo() {},
            closeTab() {},
            orderedTabs() { return this.tabs; },
            aliveCount() { return this.tabs.length; },
        },
        getAllPanes: () => [],
        // Collaborator stubs for scripts not loaded in this focused harness
        loadQuickCommands() {},
        loadHighlightRules() {},
        updateMenuShortcuts() {},
        renderQCCommandsList() {},
        renderHighlightRulesList() {},
        updateHighlightToggles() {},
        renderSSHManagerInto() {},
        _sshMgrView: () => ({}),
        getDefaultLocalProfile: () => null,
        loadAboutInfo() {},
        loadDataDirInfo() {},
        openSessionSelector() {},
        openSSHManager() {},
        openQC() {},
        openPalette() {},
        closePalette() {},
        openSearch() {},
        closeMenuPopup() {},
        SFTP: { toggleFromBar() {} },
        LinkOpen: { handleLinkActivate() {}, showLinkTip() {}, hideLinkTip() {}, invokeOpenUrl() {} },
        __tq: tq,
        __intervals: intervals,
        __calls: calls,
        __sent: sent,
        __toasts: toasts,
        __confirmations: confirmations,
        __descriptions: descriptions,
        __errors: errors,
        __warnings: warnings,
        __docListeners: docListeners,
        __windowListeners: windowListeners,
        __emit: (ch, payload) => {
            (ipcHandlers.get(ch) || []).slice().forEach(fn => fn({}, payload));
        },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    Object.defineProperty(ctx, 'ipcRenderer', {
        configurable: true,
        enumerable: true,
        get: () => ipcProxy,
        set: (next) => { currentIpc = next; },
    });

    vm.createContext(ctx);
    for (const file of PERSISTENCE_SCRIPTS) {
        vm.runInContext(readRenderer(file), ctx, { filename: file });
    }

    // Bridge lexical let/const bindings from state.js and shortcuts.js onto ctx
    // so tests can read/mutate _settingsConfig directly and inspect real
    // DEFAULT_SHORTCUTS / SHORTCUT_ACTIONS / SHORTCUT_LABELS objects.
    for (const name of ['_settingsConfig', 'CONFIG_FILE']) {
        const access = vm.runInContext(`({ get: () => ${name}, set: (v) => { ${name} = v; } })`, ctx);
        Object.defineProperty(ctx, name, {
            configurable: true,
            enumerable: true,
            get: access.get,
            set: access.set,
        });
    }
    for (const name of ['ptyBuffers', 'TERMINAL_SCHEMES', 'DEFAULT_SHORTCUTS', 'SHORTCUT_ACTIONS', 'SHORTCUT_LABELS']) {
        const getter = vm.runInContext(`() => ${name}`, ctx);
        Object.defineProperty(ctx, name, {
            configurable: true,
            enumerable: true,
            get: getter,
        });
    }

    if (initialSettings && typeof initialSettings === 'object') {
        ctx._settingsConfig = { ...initialSettings };
    }

    // Wrap real production UI feedback functions to record observations after
    // the real DOM mutation succeeds.
    const realShowToast = ctx.showToast;
    ctx.showToast = (message, isError = false) => {
        const result = realShowToast(message, isError);
        toasts.push({ message, isError: Boolean(isError) });
        return result;
    };
    const realShowConfirm = ctx.showConfirm;
    ctx.showConfirm = (message, onOk, okText, tone, onDismiss) => {
        const result = realShowConfirm(message, onOk, okText, tone, onDismiss);
        confirmations.push({ message, onOk, okText, tone, onDismiss });
        return result;
    };
    const realSetUpdateDesc = ctx._setUpdateDesc;
    ctx._setUpdateDesc = (text, color) => {
        const result = realSetUpdateDesc(text, color);
        descriptions.push({ text, color });
        return result;
    };

    // Enable the test's recording invoke handler now that main.js has finished
    // synchronous load.
    activeInvoke = (command, payload) => {
        calls.push({ command, payload });
        return safeInvoke(command, payload);
    };

    const dispatchKeydown = (init = {}) => {
        const ev = {
            key: '',
            code: '',
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            isComposing: false,
            keyCode: 0,
            target: doc.body,
            defaultPrevented: false,
            propagationStopped: false,
            immediatePropagationStopped: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; },
            stopImmediatePropagation() { this.immediatePropagationStopped = true; this.propagationStopped = true; },
            ...init,
        };
        for (const fn of (docListeners.get('keydown:c') || []).slice()) {
            if (ev.immediatePropagationStopped) break;
            fn(ev);
        }
        return ev;
    };

    return {
        context: ctx,
        doc,
        elements,
        tq,
        intervals,
        calls,
        sent,
        toasts,
        confirmations,
        descriptions,
        errors,
        warnings,
        DEFAULT_SHORTCUTS: ctx.DEFAULT_SHORTCUTS,
        SHORTCUT_ACTIONS: ctx.SHORTCUT_ACTIONS,
        SHORTCUT_LABELS: ctx.SHORTCUT_LABELS,
        dispatchKeydown,
        eval: (code) => vm.runInContext(code, ctx),
    };
}

// Load the full renderer VM (tabs/terminal/ipc) plus full real
// tab-serialize.js, restore-content.js, and main.js (no source slicing).
export function loadRendererPersistenceVm(options = {}) {
    const ctx = loadVm(options);
    const intervals = new Map();
    let intervalSeq = 0;

    if (!ctx.document.documentElement) {
        const html = ctx.document.body?.parentElement || ctx.document.createElement('html');
        if (!html.style) html.style = {};
        if (typeof html.style.setProperty !== 'function') html.style.setProperty = () => {};
        if (typeof html.style.getPropertyValue !== 'function') html.style.getPropertyValue = () => '';
        ctx.document.documentElement = html;
    }
    if (!ctx.document.fonts) {
        ctx.document.fonts = { load: () => Promise.resolve([]), add() {} };
    }
    if (typeof ctx.setInterval !== 'function') {
        ctx.setInterval = (fn, ms) => {
            const id = ++intervalSeq;
            intervals.set(id, { id, fn, ms: Number(ms) || 0 });
            return id;
        };
        ctx.clearInterval = (id) => intervals.delete(id);
    }
    ctx.__intervals = intervals;

    // Remove the empty saveConfig stub from renderer-vm.mjs so main.js installs
    // the real production saveConfig, resetSaveConfigCache, and _handleBeforeQuit.
    delete ctx.saveConfig;
    for (const file of ['tab-serialize.js', 'restore-content.js', 'main.js']) {
        vm.runInContext(readRenderer(file), ctx, { filename: file });
    }
    return ctx;
}
