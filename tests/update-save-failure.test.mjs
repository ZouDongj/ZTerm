// Regression: final persistence failures during update install or window quit
// must halt the exit, restore controls/prompts, and keep settings + tab saves
// strictly ordered. Runs the FULL real main.js, settings.js, shortcuts.js, and
// utils.js stack via loadPersistenceVm (no source slicing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPersistenceVm, waitUntil, drainMicrotasks } from './helpers/persistence-vm.mjs';

function fixture(invoke = () => Promise.resolve()) {
    const vm = loadPersistenceVm({
        invoke,
        tabs: [{ id: 'local-1', type: 'local', name: 'Session' }],
        restored: true,
    });
    return {
        ...vm,
        get button() { return vm.elements.btnUpdateApply; },
        get updateDesc() { return vm.elements.updateDesc; },
        commandNames: () => vm.calls.map(c => c.command),
    };
}

test('saveConfig rejects to a waiting caller and logs the actual failure', async () => {
    const error = new Error('synthetic storage failure');
    const f = fixture(() => Promise.reject(error));
    await assert.rejects(f.context.saveConfig(), value => value === error);
    assert.equal(f.errors.length, 1);
});

test('failed final save stops installation and restores update controls', async () => {
    const f = fixture(command => command === 'save-last-tabs'
        ? Promise.reject(new Error('synthetic disk full')) : Promise.resolve());
    await f.context._doApplyUpdate();
    assert.deepEqual(f.commandNames(), ['save-appearance', 'save-terminal-settings', 'save-last-tabs']);
    assert.equal(f.button.disabled, false);
    assert.equal(f.button.textContent, '重启并安装');
    assert.match(f.updateDesc.textContent, /保存/);
    assert.match(f.updateDesc.textContent, /synthetic disk full/);
    assert.ok(!f.toasts.some(t => t.message.includes('正在退出并启动安装')));
});

test('installation waits for the final save and still starts after success', async () => {
    let release;
    const pendingSave = new Promise(resolve => { release = resolve; });
    const f = fixture(command => command === 'save-last-tabs' ? pendingSave : Promise.resolve());
    const updating = f.context._doApplyUpdate();
    await waitUntil(() => f.commandNames().includes('save-last-tabs'), 'final save-last-tabs started');
    assert.deepEqual(f.commandNames(), ['save-appearance', 'save-terminal-settings', 'save-last-tabs']);
    assert.equal(f.button.disabled, true);
    assert.ok(!f.toasts.some(t => t.message.includes('正在退出并启动安装')));
    release();
    await updating;
    assert.deepEqual(f.commandNames(), ['save-appearance', 'save-terminal-settings', 'save-last-tabs', 'apply-update']);
    assert.equal(f.button.disabled, true, 'successful install owns process exit');
});

test('retry after save failure persists again before installing', async () => {
    let fails = true;
    const f = fixture(command => command === 'save-last-tabs' && fails
        ? Promise.reject(new Error('temporary write failure')) : Promise.resolve());
    await f.context._doApplyUpdate();
    fails = false;
    await f.context._doApplyUpdate();
    assert.deepEqual(f.commandNames(), [
        'save-appearance', 'save-terminal-settings', 'save-last-tabs',
        'save-appearance', 'save-terminal-settings', 'save-last-tabs', 'apply-update',
    ]);
});

test('installer failure after a successful save retains its distinct message', async () => {
    const f = fixture(command => command === 'apply-update'
        ? Promise.reject(new Error('elevation prompt declined')) : Promise.resolve());
    await f.context._doApplyUpdate();
    assert.deepEqual(f.commandNames(), ['save-appearance', 'save-terminal-settings', 'save-last-tabs', 'apply-update']);
    assert.equal(f.button.disabled, false);
    assert.equal(f.updateDesc.textContent, '已取消管理员授权，更新未安装');
});

test('fire-and-forget saves remain handled while preserving the rejection for awaiters', async () => {
    const f = fixture(() => Promise.reject(new Error('background save failure')));
    f.context.saveConfig();
    await waitUntil(() => f.errors.length === 1, 'fire-and-forget saveConfig logs failure');
    assert.equal(f.errors.length, 1);
});

test('update waits for queued settings and saves the latest snapshot before exiting', async () => {
    let release;
    const pendingAppearance = new Promise(resolve => { release = resolve; });
    const terminalValues = [];
    const f = fixture((command, payload) => {
        if (command === 'save-appearance') return pendingAppearance;
        if (command === 'save-terminal-settings') terminalValues.push(payload.scrollback);
        return Promise.resolve();
    });
    f.context._settingsConfig.scrollback = 10000;
    const prior = f.context.persistSettings();
    f.context._settingsConfig.scrollback = 20000;
    const updating = f.context._doApplyUpdate();
    try {
        await waitUntil(() => f.commandNames().includes('save-appearance'), 'queued save-appearance dispatched');
        await drainMicrotasks();
        assert.deepEqual(f.commandNames(), ['save-appearance'], 'installation must wait for the settings queue');
    } finally {
        release();
        await prior;
        await updating;
    }
    assert.deepEqual(terminalValues, [10000, 20000]);
    assert.deepEqual(f.commandNames().slice(-2), ['save-last-tabs', 'apply-update']);
});

test('a failed final settings snapshot blocks update before saving tabs or installing', async () => {
    const f = fixture(command => command === 'save-terminal-settings'
        ? Promise.reject(new Error('synthetic settings write failure')) : Promise.resolve());
    await f.context._doApplyUpdate();
    assert.deepEqual(f.commandNames(), ['save-appearance', 'save-terminal-settings']);
    assert.equal(f.button.disabled, false);
    assert.match(f.updateDesc.textContent, /synthetic settings write failure/);
});

test('successful ordinary quit saves once and sends quit-ready', async () => {
    const f = fixture(() => Promise.resolve());
    await f.context._handleBeforeQuit();
    assert.deepEqual(f.commandNames(), ['save-last-tabs']);
    assert.deepEqual(f.sent.map(call => call.command), ['quit-ready']);
    assert.deepEqual(f.confirmations, []);
});

test('failed ordinary-quit save cancels quit, shows an actionable error, and permits retry', async () => {
    let fails = true;
    const f = fixture(command => command === 'save-last-tabs' && fails
        ? Promise.reject(new Error('synthetic quit save failure')) : Promise.resolve());
    await f.context._handleBeforeQuit();
    assert.deepEqual(f.commandNames(), ['save-last-tabs', 'cancel-quit', 'reveal-window-for-prompt']);
    assert.deepEqual(f.sent, [], 'a failed save must never send quit-ready');
    assert.match(f.toasts.at(-1).message, /已取消退出/);
    assert.match(f.toasts.at(-1).message, /写入权限和可用空间/);
    assert.match(f.toasts.at(-1).message, /synthetic quit save failure/);
    assert.equal(f.confirmations.length, 1);
    assert.match(f.confirmations[0].message, /修复问题后重试/);

    fails = false;
    await f.context._handleBeforeQuit();
    assert.deepEqual(f.commandNames(), ['save-last-tabs', 'cancel-quit', 'reveal-window-for-prompt', 'save-last-tabs']);
    assert.deepEqual(f.sent.map(call => call.command), ['quit-ready']);
});

test('only the deliberate discard action can quit after a failed final save', async () => {
    const f = fixture(command => command === 'save-last-tabs'
        ? Promise.reject(new Error('synthetic quit save failure')) : Promise.resolve());
    await f.context._handleBeforeQuit();
    assert.deepEqual(f.sent, []);
    assert.equal(f.confirmations[0].okText, '放弃未保存状态并退出');

    // Click the real #confirm-ok button wired by utils.js showConfirm.
    f.elements.confirmOk.click();
    assert.deepEqual(f.sent.map(call => call.command), ['quit-ready']);
    assert.deepEqual(f.commandNames(), ['save-last-tabs', 'cancel-quit', 'reveal-window-for-prompt'], 'discard must not retry the save');
});
