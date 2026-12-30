// Minimal VM harness for tests that load the full src/renderer/main.js
// (optionally preceded by renderer scripts such as shortcut-utils.js,
// shortcuts.js, or ipc.js) without pulling in the full tabs/terminal/settings
// stack. Always fakes setTimeout, setInterval, requestAnimationFrame,
// MutationObserver, and document.fonts so module load never leaks Node timers
// or mutates test-staged state from the startup async IIFE.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const readRenderer = (file) => readFileSync(new URL(`../../src/renderer/${file}`, import.meta.url), 'utf8');

function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
        add: (...cs) => cs.forEach(c => { if (c) set.add(c); }),
        remove: (...cs) => cs.forEach(c => set.delete(c)),
        toggle: (c, force) => {
            const on = force === undefined ? !set.has(c) : !!force;
            if (on) set.add(c);
            else set.delete(c);
            return on;
        },
        contains: (c) => set.has(c),
    };
}

function makeMinimalEl(tag = 'div', classes = []) {
    const attrs = new Map();
    const styleProps = new Map();
    return {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        children: [],
        parentElement: null,
        innerHTML: '',
        textContent: '',
        style: {
            setProperty: (k, v) => styleProps.set(String(k), String(v)),
            getPropertyValue: (k) => styleProps.get(String(k)) || '',
        },
        classList: makeClassList(classes),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
        matches: () => false,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
    };
}

export function loadMainMinimalVm({
    scripts = [],
    document: docOverride = null,
    windowProps = {},
    globals = {},
    invoke = () => Promise.resolve(null),
    send = null,
    console: consoleOverride = null,
    startNow = 0,
    useFakeDate = false,
    raf = null,
    holdGetDataDirDuringBoot = true,
} = {}) {
    let now = startNow;
    let nextTimerId = 1;
    let nextIntervalId = 1;
    const timers = new Map();
    const intervals = new Map();
    const observers = [];
    const docListeners = new Map();
    const windowListeners = new Map();
    const ipcHandlers = new Map();
    const sends = [];
    const invokeCalls = [];

    const defaultHtml = makeMinimalEl('html');
    const defaultBody = makeMinimalEl('body');
    defaultHtml.children.push(defaultBody);
    defaultBody.parentElement = defaultHtml;

    const isCapture = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));
    const addDocListener = (type, fn, capture) => {
        const key = type + (isCapture(capture) ? ':c' : ':b');
        if (!docListeners.has(key)) docListeners.set(key, []);
        docListeners.get(key).push(fn);
    };
    const removeDocListener = (type, fn, capture) => {
        const key = type + (isCapture(capture) ? ':c' : ':b');
        const list = docListeners.get(key);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
    };

    const doc = {
        documentElement: defaultHtml,
        body: defaultBody,
        fonts: { load: () => Promise.resolve([]), add() {} },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeMinimalEl(tag),
        addEventListener: addDocListener,
        removeEventListener: removeDocListener,
        ...(docOverride || {}),
    };
    if (!doc.documentElement) doc.documentElement = defaultHtml;
    if (!doc.body) doc.body = defaultBody;
    if (!doc.fonts) doc.fonts = { load: () => Promise.resolve([]), add() {} };
    if (!doc.querySelectorAll) doc.querySelectorAll = () => [];
    if (!doc.querySelector) doc.querySelector = () => null;
    if (!doc.getElementById) doc.getElementById = () => null;
    if (!doc.addEventListener) doc.addEventListener = addDocListener;
    if (!doc.removeEventListener) doc.removeEventListener = removeDocListener;

    const safeInvoke = (cmd, payload) => Promise.resolve(invoke(cmd, payload));

    let activeInvoke = (cmd, payload) => {
        if (holdGetDataDirDuringBoot && cmd === 'get-data-dir-info') {
            return new Promise(() => {});
        }
        if (cmd === 'renderer-ready') return Promise.resolve();
        invokeCalls.push({ cmd, payload });
        return safeInvoke(cmd, payload);
    };

    const ipcRenderer = {
        on(ch, fn) {
            if (!ipcHandlers.has(ch)) ipcHandlers.set(ch, []);
            ipcHandlers.get(ch).push(fn);
        },
        once(ch, fn) {
            const wrapped = (...args) => {
                ipcRenderer.removeListener(ch, wrapped);
                fn(...args);
            };
            ipcRenderer.on(ch, wrapped);
        },
        removeListener(ch, fn) {
            const list = ipcHandlers.get(ch);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        },
        send(cmd, payload) {
            sends.push({ cmd, payload });
            if (send) send(cmd, payload);
        },
        invoke(cmd, payload) {
            return activeInvoke(cmd, payload);
        },
    };

    const RealDate = Date;
    class FakeDate extends RealDate {
        static now() { return now; }
    }

    const ctx = {
        console: consoleOverride || { log() {}, warn() {}, error() {}, debug() {} },
        setTimeout: (fn, ms = 0) => {
            const id = nextTimerId++;
            timers.set(id, { id, fn, due: now + (Number(ms) || 0) });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        setInterval: (fn, ms = 0) => {
            const id = nextIntervalId++;
            intervals.set(id, { id, fn, ms: Number(ms) || 0 });
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
        requestAnimationFrame: raf || ((fn) => { if (typeof fn === 'function') fn(now); return 0; }),
        cancelAnimationFrame() {},
        MutationObserver: class {
            constructor(cb) { this._cb = cb; observers.push(this); }
            observe() {}
            disconnect() {}
        },
        document: doc,
        ipcRenderer,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = windowListeners.get(type);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        },
        TabManager: { init() {}, tabs: [], _restored: false, getActive: () => null },
        _settingsConfig: {},
        showToast() {},
        ...globals,
        ...windowProps,
    };
    if (useFakeDate) ctx.Date = FakeDate;
    ctx.window = ctx;
    ctx.globalThis = ctx;

    vm.createContext(ctx);
    for (const file of scripts) {
        vm.runInContext(readRenderer(file), ctx, { filename: file });
    }
    vm.runInContext(readRenderer('main.js'), ctx, { filename: 'main.js' });

    // Switch to the test's invoke handler after main.js completes synchronous boot.
    activeInvoke = (cmd, payload) => {
        invokeCalls.push({ cmd, payload });
        return safeInvoke(cmd, payload);
    };

    const emit = (ch, payload) => {
        (ipcHandlers.get(ch) || []).slice().forEach(fn => fn({}, payload));
    };
    const fireWindow = (type, ev = {}) => {
        (windowListeners.get(type) || []).slice().forEach(fn => fn(ev));
    };
    const fireDocKeydown = (init = {}, capture = true) => {
        const key = 'keydown:' + (capture ? 'c' : 'b');
        const ev = {
            isComposing: false,
            keyCode: 0,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; },
            ...init,
        };
        (docListeners.get(key) || []).slice().forEach(fn => fn(ev));
        return ev;
    };
    const advance = (ms = 0) => {
        const target = now + ms;
        for (;;) {
            const due = [...timers.values()]
                .filter(entry => entry.due <= target)
                .sort((a, b) => a.due - b.due || a.id - b.id);
            if (!due.length) break;
            if (due[0].due > now) now = due[0].due;
            timers.delete(due[0].id);
            due[0].fn();
        }
        now = target;
    };

    return {
        ctx,
        timers,
        intervals,
        observers,
        docListeners,
        windowListeners,
        ipcHandlers,
        sends,
        invokeCalls,
        emit,
        fireWindow,
        fireDocKeydown,
        advance,
        setNow(next) { now = next; },
        getNow() { return now; },
        clearAllTimers() {
            timers.clear();
            intervals.clear();
        },
    };
}
