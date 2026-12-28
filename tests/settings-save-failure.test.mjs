// Regression: settings persistence failures must surface visibly even on
// fire-and-forget UI events, and queued snapshots must stay strictly ordered
// without leaking mutations or stalling subsequent writes. Loads the FULL real
// settings.js / state.js / utils.js stack via loadPersistenceVm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPersistenceVm, waitUntil, drainMicrotasks } from './helpers/persistence-vm.mjs';

function fixture(invoke = () => Promise.resolve()) {
    return loadPersistenceVm({
        invoke,
        initialSettings: { fontSize: 16, scrollback: 10000, accentColor: '#61afef' },
        inputs: {
            'set-scrollback': '10000',
            'set-line-height': '1.125',
            'set-font-size': '16',
            'set-font-weight': '400',
            'set-font-weight-bold': '600',
            'set-accent': '#61afef',
        },
    });
}

test('settings save failure is visible even when the UI event ignores its promise', async () => {
    const f = fixture(() => Promise.reject(new Error('synthetic primary write failure')));
    f.context.saveAppearance();
    await waitUntil(() => f.toasts.length >= 1, 'appearance save failure toast shown');
    assert.equal(f.toasts.length, 1, 'the user must see the persistence failure');
    assert.equal(f.toasts[0].isError, true);
    assert.match(f.toasts[0].message, /保存失败/);
    assert.match(f.toasts[0].message, /synthetic primary write failure/);
    assert.deepEqual(f.calls.map(call => call.command), ['save-appearance']);
});

test('terminal-settings failure stays distinct from a successful appearance save', async () => {
    const f = fixture(command => command === 'save-terminal-settings'
        ? Promise.reject(new Error('synthetic terminal write failure')) : Promise.resolve());
    const saving = f.context.saveTerminal();
    assert.ok(saving && typeof saving.then === 'function');
    const rejected = assert.rejects(saving, /synthetic terminal write failure/);
    await waitUntil(() => f.toasts.length >= 1, 'terminal save failure toast shown');
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0].message, /synthetic terminal write failure/);
    await rejected;
});

test('settings writes are sequential and use the same captured snapshot', async () => {
    let release;
    const firstWrite = new Promise(resolve => { release = resolve; });
    const f = fixture(command => command === 'save-appearance' ? firstWrite : Promise.resolve());
    const saving = f.context.persistSettings();
    assert.deepEqual(f.calls.map(call => call.command), ['save-appearance']);
    f.context._settingsConfig.scrollback = 999;
    release();
    await saving;
    assert.deepEqual(f.calls.map(call => call.command), ['save-appearance', 'save-terminal-settings']);
    assert.equal(f.calls[1].payload.scrollback, 10000);
    assert.deepEqual(f.toasts, []);
});

test('UI-font toggle returns the persistence result to explicit callers', async () => {
    const f = fixture(() => Promise.reject(new Error('synthetic toggle write failure')));
    const saving = f.context.toggleUiFollowTerminal();
    assert.ok(saving && typeof saving.then === 'function');
    const rejected = assert.rejects(saving, /synthetic toggle write failure/);
    await waitUntil(() => f.toasts.length >= 1, 'toggle failure toast shown');
    await rejected;
    assert.equal(f.toasts.length, 1);
});

test('overlapping snapshots cannot let an older terminal save overwrite the latest value', async () => {
    let releaseA;
    let releaseB;
    const replyA = new Promise(resolve => { releaseA = resolve; });
    const replyB = new Promise(resolve => { releaseB = resolve; });
    const terminalWrites = [];
    const f = fixture((command, payload) => {
        if (command === 'save-appearance') return payload.fontSize === 16 ? replyA : replyB;
        terminalWrites.push(payload.scrollback);
        return Promise.resolve();
    });
    f.context._settingsConfig.hiddenProfiles = ['original'];
    const savingA = f.context.persistSettings();
    f.context._settingsConfig = { ...f.context._settingsConfig, fontSize: 18, scrollback: 20000, hiddenProfiles: ['latest'] };
    const savingB = f.context.persistSettings();
    f.context._settingsConfig.hiddenProfiles.push('after-capture');
    let bFinished = false;
    savingB.then(() => { bFinished = true; });
    releaseB();
    await drainMicrotasks();
    const bFinishedBeforeA = bFinished;
    releaseA();
    await Promise.all([savingA, savingB]);
    assert.deepEqual(terminalWrites, [10000, 20000], 'the most recent snapshot must remain authoritative');
    assert.equal(bFinishedBeforeA, false, 'the later save must wait for the entire older snapshot');
    assert.deepEqual(f.calls.map(call => call.command), [
        'save-appearance', 'save-terminal-settings', 'save-appearance', 'save-terminal-settings',
    ]);
    assert.deepEqual(f.calls.filter(call => call.command === 'save-terminal-settings')
        .map(call => Array.from(call.payload.hiddenProfiles)), [['original'], ['latest']]);
    assert.deepEqual(f.toasts, []);
});

test('a failed snapshot rejects only its caller and does not stall the next queued save', async () => {
    let rejectA;
    const replyA = new Promise((_resolve, reject) => { rejectA = reject; });
    const terminalWrites = [];
    const f = fixture((command, payload) => {
        if (command === 'save-appearance' && payload.fontSize === 16) return replyA;
        if (command === 'save-terminal-settings') terminalWrites.push(payload.scrollback);
        return Promise.resolve();
    });
    const savingA = f.context.persistSettings();
    const failedA = assert.rejects(savingA, /synthetic first snapshot failure/);
    f.context._settingsConfig = { ...f.context._settingsConfig, fontSize: 18, scrollback: 20000 };
    const savingB = f.context.persistSettings();
    await waitUntil(() => f.calls.length >= 1, 'first snapshot save-appearance dispatched');
    await drainMicrotasks();
    const callsBeforeFailure = f.calls.map(call => call.command);
    rejectA(new Error('synthetic first snapshot failure'));
    await Promise.all([failedA, savingB]);
    assert.deepEqual(callsBeforeFailure, ['save-appearance']);
    assert.deepEqual(terminalWrites, [20000]);
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0].message, /synthetic first snapshot failure/);
    f.context._settingsConfig.scrollback = 30000;
    await f.context.persistSettings();
    assert.deepEqual(terminalWrites, [20000, 30000]);
    assert.equal(f.toasts.length, 1, 'successful queued snapshots must not repeat the previous failure');
});
