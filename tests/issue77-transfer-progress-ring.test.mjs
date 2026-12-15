// Regression and contract tests for Issue #77:
// Titlebar SFTP transfer button aggregate progress ring (Chrome-style download ring).
// Covers:
// 1. Pure aggregate progress state calculation (src/renderer/sftp-progress-ring.js).
// 2. Real TransferManager + sftp-progress-ring.js integration in the shared SFTP VM.
// 3. Semantic HTML & Modern Web Guidance CSS contract assertions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const require = createRequire(import.meta.url);
const {
    computeTransferRingState,
    isActiveTransfer,
} = require('../src/renderer/sftp-progress-ring.js');

const rendererHtml = readFileSync(new URL('../src/renderer.html', import.meta.url), 'utf8');
const appCss = readFileSync(new URL('../src/renderer/app.css', import.meta.url), 'utf8');

// Mount a full-featured <progress class="transfer-progress-ring"> inside
// #transfer-btn so the real TransferManager._renderRing() DOM mutations
// (attributes + CSS custom properties) can be asserted deterministically.
function mountProgressRing(vmEnv) {
    const btn = vmEnv.ctx.document.getElementById('transfer-btn');
    const ring = vmEnv.ctx.document.createElement('progress');
    ring.className = 'transfer-progress-ring';
    const cssVars = new Map();
    ring.style = {
        setProperty(k, v) { cssVars.set(String(k), String(v)); },
        getPropertyValue(k) { return cssVars.get(String(k)) || ''; },
        removeProperty(k) { cssVars.delete(String(k)); },
    };
    ring.removeAttribute = function removeAttribute(k) {
        delete this['$' + k];
    };
    ring.hasAttribute = function hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this, '$' + k);
    };
    ring.setAttribute('max', '100');
    ring.setAttribute('value', '0');
    btn.appendChild(ring);
    return { btn, ring, cssVars };
}

// ── 1. Pure computeTransferRingState unit tests ──────────────────────────────

test('computeTransferRingState returns idle for empty or missing transfer lists', () => {
    for (const input of [[], null, undefined]) {
        const state = computeTransferRingState(input);
        assert.deepEqual(state, {
            mode: 'idle',
            activeCount: 0,
            percent: 0,
            transferredBytes: 0,
            totalBytes: 0,
            ariaValueText: '',
            tooltip: '传输任务',
        });
    }
});

test('computeTransferRingState returns complete flash when no active transfers remain and justCompleted is set', () => {
    const state = computeTransferRingState([], { justCompleted: true });
    assert.deepEqual(state, {
        mode: 'complete',
        activeCount: 0,
        percent: 100,
        transferredBytes: 0,
        totalBytes: 0,
        ariaValueText: '传输已完成',
        tooltip: '传输任务（已完成）',
    });
});

test('computeTransferRingState returns indeterminate when active transfers have unknown total (total === 0)', () => {
    const state = computeTransferRingState([
        { transferred: 0, total: 0, done: false, cancelled: false },
        { transferred: 512, total: 0, done: false, cancelled: false },
    ]);
    assert.deepEqual(state, {
        mode: 'indeterminate',
        activeCount: 2,
        percent: null,
        transferredBytes: 0,
        totalBytes: 0,
        ariaValueText: '正在传输 2 个任务',
        tooltip: '传输任务（进行中 2）',
    });
});

test('computeTransferRingState computes single-file determinate progress and caps incomplete transfer at 99%', () => {
    const mid = computeTransferRingState([{ transferred: 250, total: 1000 }]);
    assert.equal(mid.mode, 'determinate');
    assert.equal(mid.activeCount, 1);
    assert.equal(mid.percent, 25);
    assert.equal(mid.transferredBytes, 250);
    assert.equal(mid.totalBytes, 1000);
    assert.equal(mid.ariaValueText, '传输总进度 25%（进行中 1 个）');
    assert.equal(mid.tooltip, '传输任务（进行中 1 · 25%）');

    // 999 / 1000 rounds to 100%, but bytes still remain -> cap at 99%.
    const nearDone = computeTransferRingState([{ transferred: 999, total: 1000 }]);
    assert.equal(nearDone.mode, 'determinate');
    assert.equal(nearDone.percent, 99);
});

test('computeTransferRingState aggregates multi-file batches monotonically via batchCompletedBytes', () => {
    const beforeComplete = computeTransferRingState([
        { transferred: 100, total: 100 },
        { transferred: 50, total: 100 },
    ]);
    assert.equal(beforeComplete.mode, 'determinate');
    assert.equal(beforeComplete.activeCount, 2);
    assert.equal(beforeComplete.percent, 75);
    assert.equal(beforeComplete.transferredBytes, 150);
    assert.equal(beforeComplete.totalBytes, 200);

    // After file 1 (100B) finishes, batchCompletedBytes carries its 100B so
    // total progress stays at 75% instead of jumping backwards to 50%.
    const afterComplete = computeTransferRingState(
        [{ transferred: 50, total: 100 }],
        { batchCompletedBytes: 100 },
    );
    assert.equal(afterComplete.mode, 'determinate');
    assert.equal(afterComplete.activeCount, 1);
    assert.equal(afterComplete.percent, 75);
    assert.equal(afterComplete.transferredBytes, 150);
    assert.equal(afterComplete.totalBytes, 200);
});

test('computeTransferRingState stays indeterminate when batchCompletedBytes > 0 but active transfers have unknown total (no fake 99% -> 0% jump)', () => {
    const waiting = computeTransferRingState(
        [{ transferred: 0, total: 0 }],
        { batchCompletedBytes: 1024 },
    );
    assert.deepEqual(waiting, {
        mode: 'indeterminate',
        activeCount: 1,
        percent: null,
        transferredBytes: 0,
        totalBytes: 0,
        ariaValueText: '正在传输 1 个任务',
        tooltip: '传输任务（进行中 1）',
    });

    // Once the active transfer reports its real size, progress switches cleanly to determinate.
    const started = computeTransferRingState(
        [{ transferred: 2048, total: 10240 }],
        { batchCompletedBytes: 1024 },
    );
    assert.equal(started.mode, 'determinate');
    assert.equal(started.activeCount, 1);
    assert.equal(started.transferredBytes, 3072);
    assert.equal(started.totalBytes, 11264);
    assert.equal(started.percent, Math.round((3072 / 11264) * 100));
});

test('computeTransferRingState caps mixed known and unknown size batches at <=99%', () => {
    const state = computeTransferRingState([
        { transferred: 100, total: 100 },
        { transferred: 0, total: 0 },
    ]);
    assert.equal(state.mode, 'determinate');
    assert.equal(state.activeCount, 2);
    assert.equal(state.percent, 99, 'never display 100% while an unknown-size transfer is still active');
    assert.equal(state.transferredBytes, 100);
    assert.equal(state.totalBytes, 100);

    const partial = computeTransferRingState([
        { transferred: 40, total: 100 },
        { transferred: 0, total: 0 },
    ]);
    assert.equal(partial.mode, 'determinate');
    assert.equal(partial.percent, 40);
});

test('computeTransferRingState clamps growing files (transferred > total) cleanly to <=100%', () => {
    const single = computeTransferRingState([{ transferred: 180, total: 100 }]);
    assert.equal(single.mode, 'determinate');
    assert.equal(single.percent, 100);
    assert.equal(single.transferredBytes, 180);
    assert.equal(single.totalBytes, 180);

    // Growing file alongside an incomplete file cannot push aggregate past 100%.
    const combined = computeTransferRingState([
        { transferred: 180, total: 100 },
        { transferred: 20, total: 200 },
    ]);
    assert.equal(combined.mode, 'determinate');
    assert.equal(combined.transferredBytes, 200);
    assert.equal(combined.totalBytes, 380);
    assert.equal(combined.percent, Math.round((200 / 380) * 100));
});

test('computeTransferRingState excludes done, cancelled, failed, errored, and null entries', () => {
    const inactive = [
        null,
        { transferred: 50, total: 100, done: true },
        { transferred: 50, total: 100, cancelled: true },
        { transferred: 50, total: 100, failed: true },
        { transferred: 50, total: 100, error: 'network reset' },
    ];
    for (const item of inactive) {
        assert.equal(isActiveTransfer(item), false);
    }
    const state = computeTransferRingState(inactive);
    assert.equal(state.mode, 'idle');
    assert.equal(state.activeCount, 0);

    // Active entry alongside inactive ones counts only the active transfer.
    const mixed = computeTransferRingState([
        ...inactive,
        { transferred: 30, total: 100, done: false, cancelled: false },
    ]);
    assert.equal(mixed.mode, 'determinate');
    assert.equal(mixed.activeCount, 1);
    assert.equal(mixed.percent, 30);
});

test('computeTransferRingState sanitizes negative, NaN, and non-finite inputs and prioritizes active work over justCompleted', () => {
    const weird = computeTransferRingState(
        [
            { transferred: -50, total: NaN },
            { transferred: Infinity, total: 100 },
        ],
        { batchCompletedBytes: -100, justCompleted: true },
    );
    assert.equal(weird.mode, 'determinate');
    assert.equal(weird.activeCount, 2);
    assert.equal(weird.percent, 0);
    assert.equal(weird.transferredBytes, 0);
    assert.equal(weird.totalBytes, 100);
});

// ── 2. Real TransferManager + sftp-progress-ring.js VM integration ───────────

test('TransferManager lifecycle drives indeterminate -> determinate -> monotonic multi-file -> complete flash -> idle', async () => {
    const vm = await loadSftpVm();
    const { btn, ring } = mountProgressRing(vm);

    // Add first transfer (total === 0 initially -> indeterminate ring).
    const id1 = vm.TransferManager.add('part1.bin', 'upload', 'sessA', undefined, '/srv/part1.bin');
    assert.equal(btn.classList.contains('progress-indeterminate'), true, 'starts in indeterminate mode');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-complete'), false);
    assert.equal(btn.classList.contains('has-active'), true, 'legacy has-active class semantics stay intact');
    assert.equal(ring.hasAttribute('value'), false, 'indeterminate <progress> omits the value attribute');
    assert.equal(ring.getAttribute('aria-valuetext'), '正在传输 1 个任务');
    assert.equal(btn.title, '传输任务（进行中 1）');

    // Add second transfer and stream progress via the real sftp-progress IPC channel.
    const id2 = vm.TransferManager.add('part2.bin', 'download', 'sessA', 'D:\\part2.bin');
    vm.emit('sftp-progress', { tabId: 'sessA', transferId: id1, transferred: 100, total: 100 });
    vm.emit('sftp-progress', { tabId: 'sessA', transferId: id2, transferred: 50, total: 100 });
    // Advance past the 300ms render throttle.
    vm.ctx.__tq.advance(300);

    assert.equal(btn.classList.contains('progress-active'), true, 'switches to determinate mode');
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(btn.classList.contains('progress-complete'), false);
    assert.equal(ring.getAttribute('value'), '75');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '75');
    assert.equal(ring.getAttribute('aria-valuetext'), '传输总进度 75%（进行中 2 个）');
    assert.equal(btn.title, '传输任务（进行中 2 · 75%）');

    // Complete file 1 while file 2 is still running: progress stays monotonic at 75% (no drop to 50%, no premature green flash).
    vm.TransferManager.complete(id1);
    assert.equal(vm.TransferManager._batchCompletedBytes, 100);
    assert.equal(btn.classList.contains('progress-active'), true, 'remains determinate while file 2 runs');
    assert.equal(btn.classList.contains('progress-complete'), false, 'no premature green completion');
    assert.equal(ring.getAttribute('value'), '75', 'no backward progress jump after file 1 finishes');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '75');
    assert.equal(btn.title, '传输任务（进行中 1 · 75%）');

    // File 2 advances to 90% -> aggregate is (100 + 90) / (100 + 100) = 95%.
    vm.TransferManager.update(id2, 90, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(ring.getAttribute('value'), '95');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '95');

    // Complete file 2 (last active): resets batch accumulator and shows green completion ring.
    vm.TransferManager.complete(id2);
    assert.equal(vm.TransferManager._batchCompletedBytes, 0);
    assert.equal(btn.classList.contains('progress-complete'), true, 'shows completion flash');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(ring.getAttribute('value'), '100');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '100');
    assert.equal(ring.getAttribute('aria-valuetext'), '传输已完成');
    assert.equal(btn.title, '传输任务（已完成）');

    // Just before 1600ms, the completion flash is still visible; at 1600ms it exits
    // completion state while holding green/100% during the CSS opacity fade-out.
    vm.ctx.__tq.advance(1599);
    assert.equal(btn.classList.contains('progress-complete'), true);
    vm.ctx.__tq.advance(1);
    assert.equal(btn.classList.contains('progress-complete'), false, 'completion flash clears after 1600ms');
    assert.equal(btn.classList.contains('progress-complete-fade'), true, 'holds green fade-out class during opacity transition');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(ring.getAttribute('value'), '0', 'semantic progress resets immediately to 0');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '100', 'visual arc stays at 100 while fading out');
    assert.equal(ring.hasAttribute('aria-valuetext'), false);
    assert.equal(btn.title, '传输任务');

    // Starting a fresh transfer clears progress-complete-fade and resets --transfer-progress to 0.
    const id3 = vm.TransferManager.add('part3.bin', 'upload', 'sessA', undefined, '/srv/part3.bin');
    assert.equal(btn.classList.contains('progress-complete-fade'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), true);
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '0');
    vm.TransferManager.cancel(id3);
});

test('cancelling the last active transfer resets cleanly to idle without green completion flash', async () => {
    const vm = await loadSftpVm();
    const { btn, ring } = mountProgressRing(vm);

    const id1 = vm.TransferManager.add('a.bin', 'upload', 'sessA', undefined, '/srv/a.bin');
    const id2 = vm.TransferManager.add('b.bin', 'upload', 'sessA', undefined, '/srv/b.bin');
    vm.TransferManager.update(id1, 100, 100);
    vm.TransferManager.update(id2, 40, 100);
    vm.ctx.__tq.advance(300);
    vm.TransferManager.complete(id1);
    assert.equal(vm.TransferManager._batchCompletedBytes, 100);

    // Cancel the remaining active transfer -> must reset to idle, never flash green complete.
    vm.TransferManager.cancel(id2);
    assert.equal(vm.TransferManager._batchCompletedBytes, 0);
    assert.equal(btn.classList.contains('progress-complete'), false, 'cancelled transfer must not flash green');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(ring.getAttribute('value'), '0');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '0');
    assert.equal(ring.hasAttribute('aria-valuetext'), false);
    assert.equal(btn.title, '传输任务');
});

test('delayed cancel removal does not clobber a sibling transfer completion flash', async () => {
    const vm = await loadSftpVm();
    const { btn } = mountProgressRing(vm);

    const id1 = vm.TransferManager.add('cancelled.bin', 'upload', 'sessA', undefined, '/srv/c.bin');
    const id2 = vm.TransferManager.add('good.bin', 'upload', 'sessA', undefined, '/srv/g.bin');
    vm.TransferManager.update(id2, 50, 100);
    vm.ctx.__tq.advance(300);

    // Cancel id1 (schedules remove(id1) in 1000ms), then complete id2 200ms later.
    vm.TransferManager.cancel(id1);
    vm.ctx.__tq.advance(200);
    vm.TransferManager.complete(id2);
    assert.equal(btn.classList.contains('progress-complete'), true, 'id2 triggers completion flash');

    // At +800ms the cancel cleanup remove(id1) runs — must keep id2's completion flash alive.
    vm.ctx.__tq.advance(800);
    assert.equal(btn.classList.contains('progress-complete'), true, 'stale cancel cleanup preserves completion flash');

    // Remaining 800ms completes the 1600ms flash window cleanly.
    vm.ctx.__tq.advance(800);
    assert.equal(btn.classList.contains('progress-complete'), false);
});

test('adding a new transfer or clearing done during the completion flash cancels the pending flash cleanly', async () => {
    const vm = await loadSftpVm();
    const { btn, ring } = mountProgressRing(vm);

    const id1 = vm.TransferManager.add('first.bin', 'download', 'sessA', 'D:\\first.bin');
    vm.TransferManager.complete(id1);
    assert.equal(btn.classList.contains('progress-complete'), true);

    // Start a new transfer mid-flash: switches immediately to indeterminate and old timer never resets it.
    const id2 = vm.TransferManager.add('second.bin', 'download', 'sessA', 'D:\\second.bin');
    assert.equal(btn.classList.contains('progress-complete'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), true);
    vm.ctx.__tq.advance(2000);
    assert.equal(btn.classList.contains('progress-indeterminate'), true, 'stale flash timer was cleared');

    // Complete id2, then click clearDone mid-flash -> returns cleanly to idle.
    vm.TransferManager.complete(id2);
    assert.equal(btn.classList.contains('progress-complete'), true);
    vm.TransferManager.clearDone();
    assert.equal(btn.classList.contains('progress-complete'), false);
    assert.equal(ring.getAttribute('value'), '0');
    assert.equal(ring.hasAttribute('aria-valuetext'), false);
    assert.equal(btn.title, '传输任务');
});

test('SFTP.uploadLocal and SFTP.download failures (rejection and { error } payload) reset ring to idle without green flash', async () => {
    const vm = await loadSftpVm();
    const { btn, ring } = mountProgressRing(vm);
    const owner = { tabId: 'sessA', path: '/srv' };

    // 1. uploadLocal rejected IPC invoke.
    const upReject = vm.SFTP.uploadLocal('D:\\fail1.bin', owner);
    await vm.drain();
    const call1 = vm.pending('sftp-upload')[0];
    assert.ok(call1, 'sftp-upload invoked');
    vm.TransferManager.update(call1.args.transferId, 40, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), true);
    vm.fail(call1, new Error('connection lost'));
    await upReject;
    assert.equal(btn.classList.contains('progress-complete'), false, 'upload rejection must not flash green');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(ring.getAttribute('value'), '0');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '0');

    // 2. uploadLocal resolved with { error }.
    const upErr = vm.SFTP.uploadLocal('D:\\fail2.bin', owner);
    await vm.drain();
    const call2 = vm.pending('sftp-upload')[0];
    vm.TransferManager.update(call2.args.transferId, 60, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), true);
    vm.settle(call2, { error: 'Permission denied' });
    await upErr;
    assert.equal(btn.classList.contains('progress-complete'), false, 'upload { error } must not flash green');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(ring.getAttribute('value'), '0');

    // 3. download rejected IPC invoke.
    const dlReject = vm.SFTP.download('/srv/a.bin', 'a.bin', 'sessA');
    await vm.drain();
    vm.settle(vm.pending('show-save-dialog')[0], { canceled: false, filePath: 'D:\\a.bin' });
    await vm.drain();
    const dlCall1 = vm.pending('sftp-download')[0];
    assert.ok(dlCall1, 'sftp-download invoked');
    vm.TransferManager.update(dlCall1.args.transferId, 30, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), true);
    vm.fail(dlCall1, new Error('channel closed'));
    await dlReject;
    assert.equal(btn.classList.contains('progress-complete'), false, 'download rejection must not flash green');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(ring.getAttribute('value'), '0');

    // 4. download resolved with { error }.
    const dlErr = vm.SFTP.download('/srv/b.bin', 'b.bin', 'sessA');
    await vm.drain();
    vm.settle(vm.pending('show-save-dialog')[0], { canceled: false, filePath: 'D:\\b.bin' });
    await vm.drain();
    const dlCall2 = vm.pending('sftp-download')[0];
    vm.TransferManager.update(dlCall2.args.transferId, 80, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), true);
    vm.settle(dlCall2, { error: 'Transfer cancelled' });
    await dlErr;
    assert.equal(btn.classList.contains('progress-complete'), false, 'download { error } must not flash green');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(ring.getAttribute('value'), '0');
});

test('late 300ms update throttle tick after immediate complete() or cancel() does not corrupt ring state', async () => {
    const vm = await loadSftpVm();
    const { btn, ring } = mountProgressRing(vm);

    // Arm 300ms _panelTimer then complete immediately before it fires.
    const id1 = vm.TransferManager.add('fast-done.bin', 'upload', 'sessA', undefined, '/srv/fast-done.bin');
    vm.TransferManager.update(id1, 60, 100);
    assert.ok(vm.TransferManager._panelTimer, 'staging: 300ms throttle timer armed');
    vm.TransferManager.complete(id1);
    assert.equal(btn.classList.contains('progress-complete'), true);
    assert.equal(ring.getAttribute('value'), '100');

    // Firing the armed 300ms throttle tick must keep complete state untouched.
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-complete'), true, 'late throttle tick preserves complete flash');
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(ring.getAttribute('value'), '100');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '100');

    // Remaining 1300ms finishes the 1600ms completion window cleanly.
    vm.ctx.__tq.advance(1300);
    assert.equal(btn.classList.contains('progress-complete'), false);

    // Arm 300ms _panelTimer then cancel immediately before it fires.
    const id2 = vm.TransferManager.add('fast-cancel.bin', 'upload', 'sessA', undefined, '/srv/fast-cancel.bin');
    vm.TransferManager.update(id2, 60, 100);
    assert.ok(vm.TransferManager._panelTimer, 'staging: 300ms throttle timer armed');
    vm.TransferManager.cancel(id2);
    assert.equal(btn.classList.contains('progress-active'), false);
    assert.equal(btn.classList.contains('progress-complete'), false);

    // Firing the armed 300ms throttle tick must keep idle state clean.
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), false, 'late throttle tick does not resurrect active ring');
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
    assert.equal(btn.classList.contains('progress-complete'), false);
    assert.equal(ring.getAttribute('value'), '0');
    assert.equal(ring.style.getPropertyValue('--transfer-progress'), '0');
});

test('TransferManager.complete sanitizes total and transferred independently so non-finite total does not discard valid transferred bytes', async () => {
    const vm = await loadSftpVm();
    const { ring } = mountProgressRing(vm);

    const id1 = vm.TransferManager.add('weird.bin', 'upload', 'sessA', undefined, '/srv/weird.bin');
    const id2 = vm.TransferManager.add('normal.bin', 'upload', 'sessA', undefined, '/srv/normal.bin');
    vm.TransferManager.update(id1, 500, Infinity);
    vm.TransferManager.update(id2, 500, 1000);
    vm.TransferManager.complete(id1);

    assert.equal(vm.TransferManager._batchCompletedBytes, 500, 'valid transferred bytes preserved when total is Infinity');
    // Aggregate is (500 + 500) / (500 + 1000) = 67%.
    assert.equal(ring.getAttribute('value'), '67');
});

test('TransferManager._renderRing is null-safe when .transfer-progress-ring is absent or SftpProgressRing is unloaded', async () => {
    // Default sftp-vm DOM has #transfer-btn WITHOUT .transfer-progress-ring.
    const vm = await loadSftpVm();
    const btn = vm.ctx.document.getElementById('transfer-btn');
    assert.equal(btn.querySelector('.transfer-progress-ring'), null, 'staging: minimal DOM omits ring element');

    const id = vm.TransferManager.add('minimal.txt', 'upload', 'sessA', undefined, '/srv/minimal.txt');
    vm.TransferManager.update(id, 50, 100);
    vm.ctx.__tq.advance(300);
    assert.equal(btn.classList.contains('progress-active'), true);
    assert.equal(btn.title, '传输任务（进行中 1 · 50%）');
    vm.TransferManager.complete(id);
    assert.equal(btn.classList.contains('progress-complete'), true);

    // Even when SftpProgressRing is unavailable, fallback stays safe without throwing.
    vm.ctx.SftpProgressRing = undefined;
    vm.ctx.window.SftpProgressRing = undefined;
    const id2 = vm.TransferManager.add('fallback.txt', 'upload', 'sessA', undefined, '/srv/fallback.txt');
    assert.equal(btn.classList.contains('progress-indeterminate'), true);
    vm.TransferManager.cancel(id2);
    assert.equal(btn.classList.contains('progress-indeterminate'), false);
});

// ── 3. Static HTML & CSS contract assertions ─────────────────────────────────

test('renderer.html loads sftp-progress-ring.js right before sftp.js and mounts semantic <progress> inside #transfer-btn', () => {
    const ringScriptIdx = rendererHtml.indexOf('<script src="renderer/sftp-progress-ring.js"></script>');
    const sftpScriptIdx = rendererHtml.indexOf('<script src="renderer/sftp.js"></script>');
    assert.ok(ringScriptIdx > 0, 'sftp-progress-ring.js script tag exists');
    assert.ok(sftpScriptIdx > ringScriptIdx, 'sftp-progress-ring.js loads before sftp.js');

    const btnMatch = rendererHtml.match(/<div class="transfer-btn" id="transfer-btn"[\s\S]*?<\/div>/);
    assert.ok(btnMatch, '#transfer-btn markup found');
    const markup = btnMatch[0];
    assert.match(markup, /<progress\b[^>]*class="transfer-progress-ring"[^>]*max="100"[^>]*value="0"[^>]*aria-label="SFTP 传输总进度"[^>]*><\/progress>/,
        'semantic <progress> ring element is always mounted');
    assert.match(markup, /<svg\b[^>]*aria-hidden="true"/,
        'decorative transfer icon SVG is hidden from assistive technology');
    assert.ok(markup.includes('<span class="transfer-count"></span>'), 'keeps .transfer-count node');
    assert.ok(markup.includes('<span class="transfer-badge-dot"></span>'), 'keeps .transfer-badge-dot node');
});

test('app.css satisfies Modern Web Guidance progress-ring contract (registered @property, mask fallback, reduced-motion, forced-colors)', () => {
    // Top-level @property registration.
    assert.match(appCss, /@property\s+--transfer-progress\s*\{[\s\S]*?syntax\s*:\s*'<number>'[\s\S]*?inherits\s*:\s*true[\s\S]*?initial-value\s*:\s*0/,
        'registers --transfer-progress numeric @property');

    // Native <progress> pseudo-element hiding: each vendor pseudo-element MUST be its
    // own standalone rule (comma-grouping unknown pseudo-elements makes Chromium drop
    // the entire unforgiving selector list).
    assert.match(appCss, /(?:^|\n)\s*progress\.transfer-progress-ring::-webkit-progress-bar\s*\{[^}]*display\s*:\s*none/,
        'hides ::-webkit-progress-bar in its own standalone rule');
    assert.match(appCss, /(?:^|\n)\s*progress\.transfer-progress-ring::-webkit-progress-value\s*\{[^}]*display\s*:\s*none/,
        'hides ::-webkit-progress-value in its own standalone rule');
    assert.match(appCss, /(?:^|\n)\s*progress\.transfer-progress-ring::-moz-progress-bar\s*\{[^}]*display\s*:\s*none/,
        'hides ::-moz-progress-bar in its own standalone rule');
    assert.match(appCss, /(?:^|\n)\s*progress\.transfer-progress-ring::slider-fill\s*\{[^}]*display\s*:\s*none/,
        'hides ::slider-fill in its own standalone rule');
    assert.doesNotMatch(appCss, /progress\.transfer-progress-ring::(?:-[a-z]+-progress-(?:bar|value)|slider-fill)\s*,/,
        'never comma-groups vendor progress pseudo-elements in a single selector list');

    // Ring geometry, border-area clipping, and radial-gradient mask fallback.
    assert.match(appCss, /progress\.transfer-progress-ring\s*\{[\s\S]*?width\s*:\s*24px[\s\S]*?height\s*:\s*24px[\s\S]*?background-clip\s*:\s*border-area/,
        'ring uses 24x24 geometry with border-area clipping');
    assert.match(appCss, /@supports\s+not\s*\(background-clip:\s*border-area\)\s*\{[\s\S]*?progress\.transfer-progress-ring\s*\{[\s\S]*?mask-image\s*:\s*radial-gradient\(farthest-side,/,
        'provides radial-gradient(farthest-side, ...) mask fallback when border-area is unsupported');

    // Indeterminate rule must use background-image so it does not reset background-clip: border-area.
    assert.match(appCss, /\.transfer-btn\.progress-indeterminate\s+progress\.transfer-progress-ring\s*\{[\s\S]*?background-image\s*:\s*conic-gradient\(/,
        'indeterminate ring uses background-image rather than shorthand background');

    // Clean completion fade-out preserves green fill while opacity fades out.
    assert.match(appCss, /\.transfer-btn\.progress-complete-fade\s+progress\.transfer-progress-ring\s*\{[\s\S]*?opacity\s*:\s*0[\s\S]*?--ring-fill\s*:\s*#7dd58a/,
        'completion fade-out preserves green fill while opacity fades to 0');

    // Reduced-motion gating: smooth --transfer-progress transition only on active/complete states.
    assert.match(appCss, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\.transfer-btn\.progress-active\s+progress\.transfer-progress-ring\s*,\s*\.transfer-btn\.progress-complete\s+progress\.transfer-progress-ring\s*\{[\s\S]*?transition-duration\s*:\s*0\.24s\s*,\s*0\.16s/,
        'gates smooth progress transition behind prefers-reduced-motion: no-preference on active/complete states');
    assert.match(appCss, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\.transfer-btn\.progress-indeterminate\s+progress\.transfer-progress-ring\s*\{[\s\S]*?animation\s*:\s*transferRingSpin/,
        'gates indeterminate rotation behind prefers-reduced-motion: no-preference');

    // Forced-colors accessibility.
    assert.match(appCss, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?progress\.transfer-progress-ring\s*\{[\s\S]*?forced-color-adjust\s*:\s*none[\s\S]*?--ring-fill\s*:\s*CanvasText[\s\S]*?--ring-track\s*:\s*Canvas/,
        'preserves ring visibility in Windows forced-colors mode');

    // Suppress badge dot while ring is visible, position compact count pill outside the ring, keep 26x26 geometry and static clearance.
    assert.match(appCss, /\.transfer-btn\{[^}]*width:26px;height:26px/, 'titlebar button keeps 26x26 geometry');
    assert.match(appCss, /(?:^|\n)\s*#transfer-btn\s*\{[^}]*margin-right\s*:\s*4px/,
        'reserves static 4px right margin on #transfer-btn so badge clearance causes zero layout shift');
    assert.doesNotMatch(appCss, /(?:#transfer-btn|\.transfer-btn)\.progress-(?:active|indeterminate|complete)[^{]*\{[^}]*margin-right\s*:/,
        'never toggles margin-right on progress states');
    assert.match(appCss, /(?:^|\n)\s*\.transfer-count\s*\{[^}]*pointer-events\s*:\s*none/,
        'keeps base .transfer-count click-through so protruding badge never intercepts adjacent clicks');

    const activeCountRule = appCss.match(
        /\.transfer-btn\.progress-active\s+\.transfer-count\s*,\s*\.transfer-btn\.progress-indeterminate\s+\.transfer-count\s*,\s*\.transfer-btn\.progress-complete\s+\.transfer-count\s*\{([^}]*)\}/,
    );
    assert.ok(activeCountRule, 'defines outside-ring .transfer-count positioning for active, indeterminate, and complete states');
    const activeCountBody = activeCountRule[1];
    assert.match(activeCountBody, /bottom\s*:\s*-5px/, 'anchors ring-active .transfer-count at bottom: -5px');
    assert.match(activeCountBody, /right\s*:\s*-5px/, 'anchors ring-active .transfer-count at right: -5px');
    assert.match(activeCountBody, /min-width\s*:\s*11px/, 'compacts ring-active .transfer-count min-width to 11px');
    assert.match(activeCountBody, /height\s*:\s*11px/, 'compacts ring-active .transfer-count height to 11px');
    assert.match(activeCountBody, /padding\s*:\s*0\s+2\.5px/, 'compacts ring-active .transfer-count horizontal padding');
    assert.match(activeCountBody, /border-radius\s*:\s*6px/, 'uses 6px pill radius on compact .transfer-count');
    assert.match(activeCountBody, /font-size\s*:\s*8px/, 'uses 8px font-size on compact .transfer-count');
    assert.match(activeCountBody, /line-height\s*:\s*1(?:\s*;|\s*$)/, 'uses unitless line-height: 1 on compact .transfer-count');
    assert.match(activeCountBody, /box-shadow\s*:\s*0\s+0\s+0\s+1px\s+var\(--surface-win\)/,
        'separates .transfer-count pill from the ring with a 1px surface cutout shadow');
    assert.match(activeCountBody, /pointer-events\s*:\s*none/, 'keeps ring-active .transfer-count click-through');

    assert.match(appCss, /\.transfer-btn\.progress-active\s+\.transfer-badge-dot\s*,\s*\.transfer-btn\.progress-indeterminate\s+\.transfer-badge-dot\s*\{\s*display\s*:\s*none\s*\}/,
        'suppresses corner badge dot while progress ring is active');
});
