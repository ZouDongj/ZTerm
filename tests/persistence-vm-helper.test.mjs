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
    drain,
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

test('waitUntil supports async predicates that resolve to true', async () => {
    let checks = 0;
    await waitUntil(async () => {
        await Promise.resolve();
        return ++checks >= 3;
    }, 'async-checks-reach-3', { timeoutMs: 1000, intervalMs: 1 });
    assert.equal(checks, 3);
});

test('waitUntil enforces timeout on hanging async predicates with zero leaked timers', async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set();
    let rejectAbandoned = null;
    globalThis.setTimeout = (fn, ms, ...args) => {
        const id = nativeSetTimeout(() => {
            liveTimers.delete(id);
            fn(...args);
        }, ms);
        liveTimers.add(id);
        return id;
    };
    globalThis.clearTimeout = (id) => {
        liveTimers.delete(id);
        nativeClearTimeout(id);
    };
    try {
        await assert.rejects(
            () => waitUntil(
                () => new Promise((_resolve, reject) => { rejectAbandoned = reject; }),
                'hanging-async-predicate',
                { timeoutMs: 25, intervalMs: 5 },
            ),
            (err) => err instanceof Error && /waitUntil timed out after 25ms waiting for: hanging-async-predicate/.test(err.message),
        );
        assert.equal(liveTimers.size, 0, 'all race/poll timers must be cleared on async timeout');
        // Settling the abandoned promise with a rejection later must not cause unhandledRejection.
        rejectAbandoned(new Error('late abandoned rejection'));
        await Promise.resolve();
    } finally {
        globalThis.setTimeout = nativeSetTimeout;
        globalThis.clearTimeout = nativeClearTimeout;
        for (const id of liveTimers) nativeClearTimeout(id);
    }
});

test('waitUntil guards null options and rejects invalid timeoutMs/intervalMs with RangeError', async () => {
    await waitUntil(() => true, 'null-options-allowed', null);

    const invalidCases = [
        { timeoutMs: null },
        { timeoutMs: -1 },
        { timeoutMs: Number.NaN },
        { timeoutMs: Number.POSITIVE_INFINITY },
        { timeoutMs: 2_147_483_648 },
        { timeoutMs: '20' },
        { intervalMs: null },
        { intervalMs: 0 },
        { intervalMs: -5 },
        { intervalMs: Number.NaN },
        { intervalMs: Number.POSITIVE_INFINITY },
        { intervalMs: 2_147_483_648 },
        { intervalMs: '5' },
    ];
    for (const badOpts of invalidCases) {
        await assert.rejects(
            () => waitUntil(() => true, 'invalid-opts', badOpts),
            (err) => err instanceof RangeError,
            `expected RangeError for options ${JSON.stringify(badOpts)}`,
        );
    }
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

test('drain flushes deep microtask chains across macrotask boundaries', async () => {
    let p = Promise.resolve();
    let settled = false;
    for (let i = 0; i < 40; i++) p = p.then(() => {});
    p.then(() => { settled = true; });
    await drain();
    assert.equal(settled, true);
});

test('loadPersistenceVm executes real split-layout.js getAllPanes on split tabs', async () => {
    const paneTerm = { options: {} };
    const vm = loadPersistenceVm({
        tabs: [{
            id: 'split-1',
            type: 'local',
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [{ id: 'p1', term: paneTerm }, { id: 'p2', term: null }],
            },
        }],
        inputs: { 'set-font-size': '18' },
    });
    await vm.context.saveAppearance();
    assert.equal(paneTerm.options.fontSize, 18);
});
