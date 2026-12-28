// Unit tests for the shared persistence/renderer VM helper exports:
// realEscHtml / realEscAttr (loaded from full src/renderer/utils.js),
// strict monotonic waitUntil, and loadPersistenceVm / resetSaveConfigCache.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    loadPersistenceVm,
    realEscHtml,
    realEscAttr,
    waitUntil,
} from './helpers/persistence-vm.mjs';

test('waitUntil throws a clear diagnostic Error with label on timeout', async () => {
    await assert.rejects(
        () => waitUntil(() => false, 'synthetic-never-ready', { timeoutMs: 20, intervalMs: 5 }),
        (err) => err instanceof Error && /waitUntil timed out after 20ms waiting for: synthetic-never-ready/.test(err.message),
    );
});

test('waitUntil resolves once predicate becomes true', async () => {
    let ticks = 0;
    await waitUntil(() => ++ticks >= 3, 'ticks-reach-3', { timeoutMs: 1000, intervalMs: 1 });
    assert.ok(ticks >= 3);
});

test('realEscHtml and realEscAttr come from real utils.js escaping rules', () => {
    assert.equal(realEscHtml('a & b < c > d'), 'a &amp; b &lt; c &gt; d');
    assert.equal(realEscAttr(`"hi"\n'there'\r&`), '&quot;hi&quot;&#10;&#39;there&#39;&#13;&amp;');
});

test('loadPersistenceVm wires real resetSaveConfigCache to invalidate saveConfig cache', async () => {
    const vm = loadPersistenceVm({
        tabs: [{ id: 't1', name: 'shell', type: 'local', command: 'powershell.exe', args: [] }],
        restored: true,
    });
    await vm.context.saveConfig();
    assert.equal(vm.calls.length, 1);
    // Unchanged non-forced saveConfig skips redundant write via cache.
    await vm.context.saveConfig();
    assert.equal(vm.calls.length, 1);
    // resetSaveConfigCache invalidates the fingerprint so the next save writes.
    vm.context.resetSaveConfigCache();
    await vm.context.saveConfig();
    assert.equal(vm.calls.length, 2);
});
