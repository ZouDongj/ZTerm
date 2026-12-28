// Regression: the saveConfig lastTabs payload must (1) carry the
// manual-rename lock (`customName`) — tabs.js sets tab._customName on rename
// so pane changes stop overwriting the name, but the flag used to live only
// in memory, so a restart recomputed the name over the user's rename — and
// (2) gate the persisted terminal `content` on the opt-in
// 'restoreLocalContent' setting (default off) — the captured scrollback used
// to hit config.json every 15s even with the switch off, while the replay
// side alone checked the setting. Loads the REAL main.js / restore-content.js /
// tab-serialize.js stack in a VM instead of slicing function bodies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPersistenceVm } from './helpers/persistence-vm.mjs';

function fixture(tabs, settingsConfig = {}) {
    return loadPersistenceVm({
        tabs,
        restored: true,
        initialSettings: settingsConfig,
    });
}

async function savedEntries(tabs, settingsConfig) {
    const f = fixture(tabs, settingsConfig);
    await f.context.saveConfig();
    assert.equal(f.calls.length, 1, 'saveConfig issues exactly one invoke');
    assert.equal(f.calls[0].command, 'save-last-tabs');
    return f.calls[0].payload;
}

test('a manually renamed tab persists customName: true', async () => {
    const tabs = [{ id: 't1', name: 'My Deploy', type: 'local', command: 'powershell.exe', args: [], _customName: true }];
    const entries = await savedEntries(tabs);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'My Deploy');
    assert.equal(entries[0].customName, true, 'the rename lock must reach the persisted payload');
});

test('a tab without a manual rename persists customName: false', async () => {
    const tabs = [{ id: 't1', name: 'powershell', type: 'local', command: 'powershell.exe', args: [] }];
    const entries = await savedEntries(tabs);
    assert.equal(entries[0].customName, false);
});

test('a renamed split tab persists customName: true', async () => {
    const tabs = [{
        id: 't1', name: 'pair-prog', type: 'local', command: 'powershell.exe', args: [],
        _customName: true,
        splitRoot: {
            orientation: 'h',
            children: [{ id: 'p1', name: 'left', type: 'local' }, { id: 'p2', name: 'right', type: 'local' }],
            ratios: [0.5, 0.5],
        },
    }];
    const entries = await savedEntries(tabs);
    assert.equal(entries[0].customName, true);
    assert.equal(entries[0].splitRoot.orientation, 'h', 'split tree still serialized');
    assert.equal(entries[0].splitRoot.children.length, 2, 'both split leaves serialized');
    assert.deepEqual(Array.from(entries[0].splitRoot.ratios), [0.5, 0.5]);
});

test('(guard) settings tabs are still excluded from the payload', async () => {
    const tabs = [
        { id: 't1', name: 'shell', type: 'local', command: 'powershell.exe', args: [] },
        { id: 't2', name: 'Settings', type: 'settings' },
    ];
    const entries = await savedEntries(tabs);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'shell');
});

test('captured scrollback is not persisted while restoreLocalContent is off', async () => {
    const tabs = [{ id: 't1', name: 'shell', type: 'local', command: 'powershell.exe', args: [], _contentBuffer: 'secret output' }];
    for (const cfg of [{}, { restoreLocalContent: false }]) {
        const entries = await savedEntries(tabs, cfg);
        assert.equal(entries[0].content, '', 'no plaintext scrollback may reach the payload without opt-in');
    }
});

test('captured scrollback is persisted when restoreLocalContent is on', async () => {
    const tabs = [{ id: 't1', name: 'shell', type: 'local', command: 'powershell.exe', args: [], _contentBuffer: 'some output' }];
    const entries = await savedEntries(tabs, { restoreLocalContent: true });
    assert.equal(entries[0].content, 'some output', 'opt-in behavior unchanged');
});

test('(guard) split tabs never persist content, even with the setting on', async () => {
    const tabs = [{
        id: 't1', name: 'split', type: 'local', command: 'powershell.exe', args: [], _contentBuffer: 'pane output',
        splitRoot: {
            orientation: 'h',
            children: [{ id: 'p1', name: 'left', type: 'local' }, { id: 'p2', name: 'right', type: 'local' }],
            ratios: [0.5, 0.5],
        },
    }];
    const entries = await savedEntries(tabs, { restoreLocalContent: true });
    assert.equal(entries[0].content, '');
});

test('(guard) before the profiles restore completes, saveConfig persists nothing', async () => {
    // Regression: a periodic/quit-time save landing during startup used to
    // write the still-empty tab list over the user's saved lastTabs, wiping
    // the session. The restore sets TabManager._restored only when done.
    const f = fixture([{ id: 't1', name: 'shell', type: 'local', command: 'powershell.exe', args: [] }]);
    f.context.TabManager._restored = false;
    await f.context.saveConfig();
    assert.equal(f.calls.length, 0, 'no save-last-tabs may be issued pre-restore');
});
