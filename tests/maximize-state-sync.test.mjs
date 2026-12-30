// Regression (T33): native maximize paths (titlebar double-click, Win+Up,
// edge snap, startup restore) never reach the window_maximize command, so
// window-state-changed stayed silent and the maximize button glyph/class went
// stale — the button then acted opposite to its icon. Fix: re-read the
// authoritative window state (window.__TAURI__.window.getCurrentWindow()
// .isMaximized(), allowed by core:window:default) on every viewport resize
// and once at window-shown, applying it through the same _applyMaximizeState
// the button path uses. The full main.js runs in a minimal fake-DOM VM with
// controlled timers and a fake Tauri surface.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadMainMinimalVm } from './helpers/main-minimal-vm.mjs';

// The button presentation now comes from the real icon registry (registry SVG
// instead of MDL2 font glyphs), so inject the REAL icons.js into the VM — the
// assertions below compare against exactly what the app renders.
const require = createRequire(import.meta.url);
const { iconSvg } = require('../src/renderer/icons.js');
const RESTORE_ICON = iconSvg('copy', 12);   // maximized state: overlapping rectangles
const MAXIMIZE_ICON = iconSvg('square', 12); // restored state: single square

// Deferred so tests can control answer ordering of isMaximized.
function deferred() {
    let resolve, reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise: p, resolve, reject };
}

// Fake presentation surface: what _applyMaximizeState and window-shown touch.
function mkEl() {
    const el = { innerHTML: '' };
    const classes = new Set();
    el.classList = {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle(c, force) {
            const on = force === undefined ? !classes.has(c) : !!force;
            on ? classes.add(c) : classes.delete(c);
            return on;
        },
        contains: (c) => classes.has(c),
    };
    return el;
}

// VM fixture: full main.js loaded against faked DOM/ipcRenderer/__TAURI__ and
// controlled Date.now + timers. `respond` is invoked per isMaximized call and
// returns a value/promise; `getCurrentWindow` overrides the Tauri window factory.
function fixture(respond, { getCurrentWindow } = {}) {
    const btn = mkEl();
    const winEl = mkEl();
    const tauriGetWindow = getCurrentWindow || (() => ({ isMaximized: () => respond() }));
    const vm = loadMainMinimalVm({
        scripts: ['host-bridge.js'],
        startNow: 1000,
        useFakeDate: true,
        globals: { Icons: { iconSvg } },
        document: {
            getElementById: (id) => (id === 'win-maximize' ? btn : null),
            querySelector: (sel) => (sel === '.window' ? winEl : null),
            querySelectorAll: () => [],
        },
        windowProps: {
            __TAURI__: {
                window: {
                    getCurrentWindow: tauriGetWindow,
                },
            },
        },
    });
    const fireResize = () => vm.fireWindow('resize');
    const emit = (ch, payload) => vm.emit(ch, payload);
    return { ctx: vm.ctx, btn, winEl, fireResize, emit, advance: vm.advance };
}

const flush = () => new Promise((r) => setImmediate(r));

test('native maximize (Win+Up / titlebar double-click) syncs icon and class via resize', async () => {
    const { btn, winEl, fireResize } = fixture(() => Promise.resolve(true));
    fireResize();
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'restore icon after native maximize');
    assert.ok(winEl.classList.contains('is-maximized'), 'window carries is-maximized');
});

test('native unmaximize restores the maximize icon and clears the class', async () => {
    const { btn, winEl, fireResize } = fixture(() => Promise.resolve(false));
    fireResize();
    await flush();
    assert.equal(btn.innerHTML, MAXIMIZE_ICON, 'maximize icon after native unmaximize');
    assert.ok(!winEl.classList.contains('is-maximized'), 'is-maximized cleared');
});

test('startup window-shown syncs a restored-maximized window without any resize', async () => {
    const { btn, winEl, emit } = fixture(() => Promise.resolve(true));
    emit('window-shown', {});
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'restore icon after startup maximize restore');
    assert.ok(winEl.classList.contains('is-maximized'), 'window carries is-maximized');
});

test('a stale in-flight answer cannot overwrite a newer query result', async () => {
    let mode = 'held';
    const held = deferred();
    const { btn, fireResize, advance } = fixture(() => (mode === 'held' ? held.promise : Promise.resolve(true)));
    fireResize();               // query 1 stays pending (pre-toggle answer: false)
    mode = 'settled';
    fireResize();               // queued on trailing throttle edge
    advance(100);               // query 2 answers maximized immediately
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'latest answer applied');
    held.resolve(false);        // stale pre-toggle answer lands late
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'stale answer discarded');
});

test('button-path event retires an in-flight native query', async () => {
    const held = deferred();
    const { btn, fireResize, emit } = fixture(() => held.promise);
    fireResize();               // native query in flight (would answer false)
    emit('window-state-changed', { maximized: true });
    assert.equal(btn.innerHTML, RESTORE_ICON, 'button-path state applied synchronously');
    held.resolve(false);        // pre-toggle answer arrives after the toggle
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'in-flight native answer retired by the button path');
});

test('button-path event still applies state unchanged (existing behavior)', async () => {
    const { btn, winEl, emit } = fixture(() => Promise.resolve(false));
    emit('window-state-changed', { maximized: true });
    assert.equal(btn.innerHTML, RESTORE_ICON);
    assert.ok(winEl.classList.contains('is-maximized'));
    emit('window-state-changed', { maximized: false });
    assert.equal(btn.innerHTML, MAXIMIZE_ICON);
    assert.ok(!winEl.classList.contains('is-maximized'));
});

test('missing or broken Tauri API: sync is a silent no-op, presentation untouched', async () => {
    const broken = [
        () => { throw new Error('no window'); },
        () => null,
        () => ({ notIsMaximized: true }),
    ];
    for (const getCurrentWindow of broken) {
        const { btn, fireResize } = fixture(() => { throw new Error('must not be called'); }, { getCurrentWindow });
        btn.innerHTML = 'untouched';
        assert.doesNotThrow(() => fireResize());
        await flush();
        assert.equal(btn.innerHTML, 'untouched', `presentation untouched (${getCurrentWindow.name || 'case'})`);
    }
    // __TAURI__ entirely absent (pre-Tauri-injection window): same no-op.
    const plain = fixture(() => { throw new Error('must not be called'); });
    plain.ctx.window.__TAURI__ = undefined;
    plain.btn.innerHTML = 'untouched';
    assert.doesNotThrow(() => plain.fireResize());
    await flush();
    assert.equal(plain.btn.innerHTML, 'untouched');
    // HostBridge entirely absent (even with __TAURI__ present): fresh fixture
    // runs runQuery() immediately on the leading edge and remains a no-op.
    const noBridge = fixture(() => { throw new Error('must not be called'); });
    noBridge.ctx.window.HostBridge = undefined;
    noBridge.btn.innerHTML = 'untouched';
    assert.doesNotThrow(() => noBridge.fireResize());
    await flush();
    assert.equal(noBridge.btn.innerHTML, 'untouched');
});

test('rejected isMaximized keeps the last applied state (no crash)', async () => {
    const { btn, fireResize, emit } = fixture(() => Promise.reject(new Error('ipc failed')));
    emit('window-state-changed', { maximized: true });
    fireResize();
    await flush();
    assert.equal(btn.innerHTML, RESTORE_ICON, 'rejection leaves the last state in place');
});
