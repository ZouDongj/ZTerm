// ZTerm - statusbar show/hide toggle (toggle-statusbar) unit tests (node --test)
// Loads the REAL shortcuts.js, shortcut-utils.js, state.js, and settings.js
// scripts via loadPersistenceVm so shortcut bindings, handlers, labels, DOM
// class toggles, and settings persistence/load paths run directly with zero
// regex/source slicing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadPersistenceVm, waitUntil } from './helpers/persistence-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// ── shortcut registration and conflicts ──

test('DEFAULT_SHORTCUTS 含 toggle-statusbar 且组合键在候选集内', () => {
    const vm = loadPersistenceVm();
    const defaults = vm.DEFAULT_SHORTCUTS;
    assert.ok('toggle-statusbar' in defaults, 'toggle-statusbar entry missing');
    // candidate chain: Ctrl+Shift+S (falls through if taken by sshPanel) → Ctrl+Shift+B → Ctrl+Alt+B
    assert.match(defaults['toggle-statusbar'], /^Ctrl\+(?:Shift\+B|Alt\+B|Shift\+S)$/);
});

test('toggle-statusbar 组合键与其它默认快捷键无冲突', () => {
    const vm = loadPersistenceVm();
    const defaults = vm.DEFAULT_SHORTCUTS;
    const combos = Object.values(defaults);
    assert.equal(new Set(combos).size, combos.length, 'duplicate combo in DEFAULT_SHORTCUTS');
    // Ctrl+Shift+S is already taken by the SSH panel: the new entry must not use it
    if (defaults['toggle-statusbar'] === 'Ctrl+Shift+S') {
        assert.notEqual(defaults.sshPanel, 'Ctrl+Shift+S');
    }
});

test('toggle-statusbar 组合键未被 renderer.html 硬编码占用', () => {
    const html = readFileSync(path.join(root, 'src', 'renderer.html'), 'utf8');
    const vm = loadPersistenceVm();
    const defaults = vm.DEFAULT_SHORTCUTS;
    assert.ok(!html.includes(`'${defaults['toggle-statusbar']}'`), 'renderer.html hardcodes the same combo');
});

test('SHORTCUT_ACTIONS 提供 toggle-statusbar 处理器（翻转 + toast）', async () => {
    const vm = loadPersistenceVm();
    assert.equal(typeof vm.SHORTCUT_ACTIONS['toggle-statusbar'], 'function', 'toggle-statusbar action handler missing');

    // First invocation: default visible → hidden, persists showStatusbar: false, shows restore hint toast.
    vm.SHORTCUT_ACTIONS['toggle-statusbar']();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), true);
    assert.equal(vm.context._settingsConfig.showStatusbar, false);
    assert.equal(vm.toasts.length, 1);
    assert.match(vm.toasts[0].message, /状态栏已隐藏/);
    assert.equal(vm.calls.filter(c => c.command === 'save-appearance').at(-1)?.payload.showStatusbar, false);

    // Second invocation (via real Ctrl+Shift+B keydown when bound to default): hidden → visible.
    if (vm.DEFAULT_SHORTCUTS['toggle-statusbar'] === 'Ctrl+Shift+B') {
        const ev = vm.dispatchKeydown({ ctrlKey: true, shiftKey: true, code: 'KeyB', key: 'B' });
        assert.equal(ev.defaultPrevented, true);
    } else {
        vm.SHORTCUT_ACTIONS['toggle-statusbar']();
    }
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false);
    assert.equal(vm.context._settingsConfig.showStatusbar, true);
    assert.equal(vm.toasts.length, 2);
    assert.equal(vm.toasts[1].message, '状态栏已显示');
    await waitUntil(() => vm.calls.filter(c => c.command === 'save-appearance').length >= 2,
        'second queued save-appearance dispatched');
    assert.equal(vm.calls.filter(c => c.command === 'save-appearance').length, 2);
    assert.equal(vm.calls.filter(c => c.command === 'save-appearance').at(-1)?.payload.showStatusbar, true);
});

test('SHORTCUT_LABELS 含 toggle-statusbar（设置页快捷键表格可自定义）', () => {
    const vm = loadPersistenceVm();
    const label = vm.SHORTCUT_LABELS['toggle-statusbar'];
    assert.equal(typeof label, 'string');
    assert.ok(label.length > 0, 'toggle-statusbar shortcut label missing');

    vm.context.renderShortcutsList();
    assert.ok(vm.elements.shortcutsTable.innerHTML.includes(label), 'shortcuts table must render toggle-statusbar row');
});

// ── state.js behavior (real source loaded via vm) ──

test('applyStatusbarVisibility：字段缺失（旧配置）默认显示', () => {
    const vm = loadPersistenceVm();
    vm.context.applyStatusbarVisibility();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false);
});

test('applyStatusbarVisibility：显式 false 才隐藏，true 显示', () => {
    const vm = loadPersistenceVm();
    vm.context._settingsConfig.showStatusbar = false;
    vm.context.applyStatusbarVisibility();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), true);
    vm.context._settingsConfig.showStatusbar = true;
    vm.context.applyStatusbarVisibility();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false);
});

test('toggleStatusbar：翻转可见性、写回配置并持久化', async () => {
    const vm = loadPersistenceVm();
    // first call: default visible → hidden, returns false
    const r1 = vm.context.toggleStatusbar();
    assert.equal(r1, false);
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), true);
    assert.equal(vm.context._settingsConfig.showStatusbar, false);
    assert.equal(vm.calls.filter(c => c.command === 'save-appearance').length, 1);
    // second call: hidden → visible, returns true
    const r2 = vm.context.toggleStatusbar();
    assert.equal(r2, true);
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false);
    assert.equal(vm.context._settingsConfig.showStatusbar, true);
    await waitUntil(() => vm.calls.filter(c => c.command === 'save-appearance').length >= 2,
        'second queued toggleStatusbar save-appearance dispatched');
    assert.equal(vm.calls.filter(c => c.command === 'save-appearance').length, 2);
});

// ── settings.js persistence wiring ──

test('persistSettings 的 save-appearance 载荷包含 showStatusbar', async () => {
    const vm = loadPersistenceVm({ initialSettings: { showStatusbar: false } });
    await vm.context.persistSettings();
    assert.equal(vm.toasts.length, 0, 'successful persistence must not report failure');
    assert.equal(vm.calls.find(call => call.command === 'save-appearance')?.payload.showStatusbar, false);
});

test('loadSettings 启动时调用 applyStatusbarVisibility（成功与回退两条路径）', async () => {
    // Success path: loaded appearance.showStatusbar drives hide-statusbar on body.
    let mode = 'hidden';
    const vm = loadPersistenceVm({
        invoke: (cmd) => {
            if (cmd !== 'load-settings') return null;
            if (mode === 'hidden') return { appearance: { showStatusbar: false }, terminal: {}, shortcuts: {} };
            if (mode === 'visible') return { appearance: { showStatusbar: true }, terminal: {}, shortcuts: {} };
            if (mode === 'null') return null;
            return Promise.reject(new Error('synthetic load failure'));
        },
    });
    await vm.context.loadSettings();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), true, 'success path applies hidden statusbar');

    mode = 'visible';
    await vm.context.loadSettings();
    assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false, 'success path restores visible statusbar');

    // Fallback paths (null response and rejected IPC): both apply default visibility (visible).
    for (const fallbackMode of ['null', 'reject']) {
        vm.context._settingsConfig = { showStatusbar: false };
        vm.context.applyStatusbarVisibility();
        assert.equal(vm.doc.body.classList.contains('hide-statusbar'), true, 'pre-staged hidden state before fallback');
        mode = fallbackMode;
        await vm.context.loadSettings();
        assert.equal(vm.doc.body.classList.contains('hide-statusbar'), false,
            `fallback path (${fallbackMode}) must invoke applyStatusbarVisibility and reset to visible`);
    }
});
