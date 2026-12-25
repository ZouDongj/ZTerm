import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const CONTEXT_MENU_SRC = readFileSync(new URL('../src/renderer/context-menu.js', import.meta.url), 'utf8');
const F = (name, isDir = false) => ({ name, isDir, size: 1, mtime: 0 });

async function loadMenuVm() {
    const vmx = await loadSftpVm();
    vm.runInContext(CONTEXT_MENU_SRC, vmx.ctx, { filename: 'context-menu.js' });
    vmx.ctx.ContextMenu = vm.runInContext('ContextMenu', vmx.ctx);
    const warnings = [];
    vmx.ctx.console.warn = (...args) => warnings.push(args.map(a => String(a)).join(' '));
    vmx.warnings = warnings;
    return vmx;
}

async function openOn(vmx, tabId, path, files) {
    const p = vmx.SFTP.open(tabId);
    await vmx.drain();
    vmx.settle(vmx.pending('sftp-open', k => k.args.tabId === tabId)[0], { path, files: files || [] });
    await vmx.drain();
    await p;
}

function rowItems(vmx) {
    return vmx.els.body.children.filter(c => c.classList.contains('sftp-item'));
}

function entryRow(vmx, name, isDir = false) {
    return rowItems(vmx).find(r => {
        const hasDl = r.children.some(c => c.classList && c.classList.contains('sftp-item-dl'));
        return hasDl === !isDir && String(r.innerHTML || '').includes(name);
    });
}

function rightClick(target) {
    target.dispatch('contextmenu', {
        preventDefault() {},
        stopPropagation() {},
        clientX: 40,
        clientY: 40,
        target,
    });
}

function clickMenuItem(vmx, label) {
    const menu = vmx.ctx.document.getElementById('app-context-menu');
    assert.ok(menu, 'context menu mounted');
    const item = menu.children.find(c => String(c.textContent || '') === label);
    assert.ok(item, `menu item "${label}" present`);
    item.dispatch('click', { preventDefault() {}, stopPropagation() {} });
}

function captureConfirms(vmx) {
    const confirms = [];
    vmx.ctx.showConfirm = (msg, onOk, okText, tone, onDismiss) => {
        confirms.push({ msg, onOk, okText, tone, onDismiss });
    };
    return confirms;
}

async function triggerMkdirUncertainSetup(vmx, dirName = 'newdir') {
    vmx.SFTP.mkdir();
    const row = vmx.ctx.document.getElementById('sftp-mkdir-row');
    const input = row.querySelector('input');
    input.value = dirName;
    input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
    await vmx.drain();
    const call = vmx.pending('sftp-mkdir')[0];
    assert.ok(call, 'sftp-mkdir invoked');
    return call;
}

test('sftp-remove (file and directory) uncertain result warns in concise Chinese, logs detail, and refreshes read-only in same view', async () => {
    for (const [entryName, isDir, label] of [
        ['target.txt', false, '删除文件'],
        ['subdir', true, '删除目录'],
    ]) {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('keep.txt'), F(entryName, isDir)]);

        const confirms = captureConfirms(vmx);
        rightClick(entryRow(vmx, entryName, isDir));
        clickMenuItem(vmx, '删除');
        await vmx.drain();
        assert.equal(confirms.length, 1);

        const pendingRemove = confirms[0].onOk();
        await vmx.drain();
        const removeCall = vmx.pending('sftp-remove')[0];
        assert.ok(removeCall, 'sftp-remove invoked');
        vmx.settle(removeCall, { error: 'remove outcome uncertain: Timeout', uncertain: true });
        await vmx.drain();

        assert.equal(vmx.of('sftp-remove').length, 1, 'mutation must never replay');
        const readdirCall = vmx.pending('sftp-readdir', k => k.args.path === '/srv/app')[0];
        assert.ok(readdirCall, 'triggers read-only sftp-readdir refresh to reconcile server state');

        vmx.settle(readdirCall, { files: [F('keep.txt')] });
        await vmx.drain();
        await pendingRemove;

        assert.equal(vmx.toasts.length, 1);
        assert.equal(vmx.toasts[0].isErr, true);
        assert.equal(vmx.toasts[0].msg, `${label}状态未确认（可能已在远端生效），正在刷新核对`);
        assert.ok(!vmx.toasts[0].msg.includes('Timeout'), 'English technical error stays out of toast');
        assert.ok(vmx.warnings.some(w => w.includes('Timeout')), 'technical error logged via console.warn');
        assert.deepEqual(vmx.SFTP._files.map(f => f.name), ['keep.txt']);
    }
});

test('sftp-rename uncertain result warns in Chinese, logs English error, and triggers read-only refresh', async () => {
    const vmx = await loadMenuVm();
    await openOn(vmx, 'sessA', '/srv/app', [F('old.txt')]);

    const row = entryRow(vmx, 'old.txt');
    rightClick(row);
    clickMenuItem(vmx, '重命名');

    const input = row.children.find(c => c.tagName === 'INPUT');
    input.value = 'new.txt';
    input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
    await vmx.drain();

    const renameCall = vmx.pending('sftp-rename')[0];
    assert.ok(renameCall, 'sftp-rename invoked');
    vmx.settle(renameCall, { error: 'rename outcome uncertain: Timeout', uncertain: true });
    await vmx.drain();

    assert.equal(vmx.of('sftp-rename').length, 1);
    const readdirCall = vmx.pending('sftp-readdir', k => k.args.path === '/srv/app')[0];
    assert.ok(readdirCall, 'triggers read-only refresh after uncertain rename');
    vmx.settle(readdirCall, { files: [F('new.txt')] });
    await vmx.drain();

    assert.equal(vmx.toasts.length, 1);
    assert.equal(vmx.toasts[0].isErr, true);
    assert.equal(vmx.toasts[0].msg, '重命名状态未确认（可能已在远端生效），正在刷新核对');
    assert.ok(vmx.warnings.some(w => w.includes('rename outcome uncertain')));
    assert.deepEqual(vmx.SFTP._files.map(f => f.name), ['new.txt']);
});

test('sftp-mkdir uncertain result warns in Chinese and triggers read-only refresh', async () => {
    const vmx = await loadMenuVm();
    await openOn(vmx, 'sessA', '/srv/app', []);

    const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'newdir');
    vmx.settle(mkdirCall, { error: 'mkdir outcome uncertain: Timeout', uncertain: true });
    await vmx.drain();

    assert.equal(vmx.of('sftp-mkdir').length, 1);
    const readdirCall = vmx.pending('sftp-readdir', k => k.args.path === '/srv/app')[0];
    assert.ok(readdirCall, 'triggers read-only refresh after uncertain mkdir');
    vmx.settle(readdirCall, { files: [F('newdir', true)] });
    await vmx.drain();

    assert.equal(vmx.toasts.length, 1);
    assert.equal(vmx.toasts[0].isErr, true);
    assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），正在刷新核对');
    assert.ok(vmx.warnings.some(w => w.includes('mkdir outcome uncertain')));
    assert.deepEqual(vmx.SFTP._files.map(f => f.name), ['newdir']);
});

test('definite server errors without uncertain flag skip automatic refresh across remove, rename, and mkdir', async () => {
    // 1. remove
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('locked.txt')]);
        const confirms = captureConfirms(vmx);
        rightClick(entryRow(vmx, 'locked.txt'));
        clickMenuItem(vmx, '删除');
        await vmx.drain();
        const p = confirms[0].onOk();
        await vmx.drain();
        vmx.settle(vmx.pending('sftp-remove')[0], { error: 'Permission denied' });
        await vmx.drain();
        await p;
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.match(vmx.toasts[0].msg, /^删除失败: Permission denied$/);
    }

    // 2. rename
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('a.txt')]);
        const row = entryRow(vmx, 'a.txt');
        rightClick(row);
        clickMenuItem(vmx, '重命名');
        const input = row.children.find(c => c.tagName === 'INPUT');
        input.value = 'b.txt';
        input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
        await vmx.drain();
        vmx.settle(vmx.pending('sftp-rename')[0], { error: 'Permission denied' });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.match(vmx.toasts[0].msg, /^重命名失败: Permission denied$/);
    }

    // 3. mkdir
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'blocked');
        vmx.settle(mkdirCall, { error: 'File exists' });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.match(vmx.toasts[0].msg, /^创建失败: File exists$/);
    }
});

test('uncertain mutation skips refresh and shows manual-refresh hint when path changes, panel closes, or tab switches', async () => {
    // 1. Directory changed while in flight
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('moved.txt')]);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd1');
        vmx.SFTP._path = '/other/dir';
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.equal(vmx.of('sftp-open').length, 1);
        assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');
    }

    // 2. Panel closed while in flight
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd2');
        vmx.SFTP.close();
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');
    }

    // 3. Tab/session switched while in flight
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd3');
        const openB = vmx.SFTP.open('sessB');
        await vmx.drain();
        vmx.settle(vmx.pending('sftp-open', k => k.args.tabId === 'sessB')[0], { path: '/srv/app', files: [] });
        await vmx.drain();
        await openB;

        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');
    }
});

test('uncertain mutation skips refresh on in-flight view request, unlisted state, and real session death', async () => {
    // 1. Non-null _viewReq (a background navigation started and is unsettled)
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd1');
        const pendingNav = vmx.SFTP.navigate('/srv/app', { refresh: true });
        await vmx.drain();
        const navReaddir = vmx.pending('sftp-readdir')[0];
        assert.ok(navReaddir);

        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 1, 'no extra refresh while _viewReq is unsettled');
        assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');

        vmx.settle(navReaddir, { files: [] });
        await vmx.drain();
        await pendingNav;
    }

    // 2. Concurrent refresh hit subsystem refusal -> _listed became false -> must skip refresh & preserve subsystem UI
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd2');
        const bgRefresh = vmx.SFTP.refresh();
        await vmx.drain();
        vmx.fail(vmx.pending('sftp-readdir')[0], new Error('SFTP subsystem not enabled on the server: the server rejected the "sftp" subsystem request'));
        await vmx.drain();
        await bgRefresh;
        assert.equal(vmx.SFTP._listed, false);
        assert.ok(vmx.els.body.children.some(c => c.classList && c.classList.contains('sftp-error-state')));
        const toastCountBefore = vmx.toasts.length;

        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-open').length, 1, 'must not call _bind/sftp-open when _listed is false');
        assert.equal(vmx.of('sftp-readdir').length, 1, 'must not call extra sftp-readdir when _listed is false');
        assert.ok(vmx.els.body.children.some(c => c.classList && c.classList.contains('sftp-error-state')), 'subsystem error UI must remain intact');
        assert.equal(vmx.toasts.length, toastCountBefore + 1);
        assert.equal(vmx.toasts.at(-1).msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');
    }

    // 3. Real ssh-disconnect-reason marks session dead while mutation is in flight
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', []);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd3');
        const tab = vmx.ctx.TabManager.tabs.find(t => t.tabId === 'sessA');
        tab.connected = false;
        vmx.emit('ssh-disconnect-reason', { tabId: 'sessA', kind: 'error', reason: 'reset' });
        await vmx.drain();

        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();
        assert.equal(vmx.of('sftp-readdir').length, 0);
        assert.equal(vmx.toasts[0].msg, '创建目录状态未确认（可能已在远端生效），请刷新核对远端状态');
    }
});

test('follow-up refresh failure emits combined uncertain+refresh-failed warning toast across rejection, subsystem refusal, timeout, and JSON error', async () => {
    const refreshFailToast = '创建目录状态未确认，刷新核对失败，当前列表可能不是最新';
    const expectedFirstToast = '创建目录状态未确认（可能已在远端生效），正在刷新核对';

    // 1. Generic invoke rejection (reopen failed / NoChannel)
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('existing.txt')]);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd1');
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();

        vmx.fail(vmx.pending('sftp-readdir')[0], new Error('SFTP closed'));
        await vmx.drain();

        assert.equal(vmx.toasts.length, 2);
        assert.equal(vmx.toasts[0].msg, expectedFirstToast);
        assert.equal(vmx.toasts[1].isErr, true);
        assert.equal(vmx.toasts[1].msg, refreshFailToast);
        assert.ok(!String(vmx.els.body.innerHTML).includes('加载中…'), 'DOM error listing restored, not stuck loading');
    }

    // 2. Subsystem refusal on follow-up refresh
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('existing.txt')]);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd2');
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();

        vmx.fail(vmx.pending('sftp-readdir')[0], new Error('SFTP subsystem not enabled on the server: the server rejected the "sftp" subsystem request'));
        await vmx.drain();

        assert.equal(vmx.toasts.length, 2);
        assert.equal(vmx.toasts[0].msg, expectedFirstToast);
        assert.equal(vmx.toasts[1].isErr, true);
        assert.equal(vmx.toasts[1].msg, refreshFailToast);
        assert.ok(vmx.els.body.children.some(c => c.classList && c.classList.contains('sftp-error-state')));
        assert.ok(!String(vmx.els.body.innerHTML).includes('加载中…'));
    }

    // 3. 10s subsystem timeout on follow-up refresh -> old listing re-rendered AND explicit combined warning shown
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('existing.txt')]);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd3');
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();

        vmx.fail(vmx.pending('sftp-readdir')[0], new Error('SFTP subsystem not enabled on the server: no reply to the subsystem request within 10s'));
        await vmx.drain();

        assert.equal(vmx.toasts.length, 2);
        assert.equal(vmx.toasts[0].msg, expectedFirstToast);
        assert.equal(vmx.toasts[1].isErr, true);
        assert.equal(vmx.toasts[1].msg, refreshFailToast);
        assert.ok(entryRow(vmx, 'existing.txt'), 'previous listing restored cleanly');
        assert.ok(!String(vmx.els.body.innerHTML).includes('加载中…'));
    }

    // 4. Structured JSON { error } on follow-up refresh
    {
        const vmx = await loadMenuVm();
        await openOn(vmx, 'sessA', '/srv/app', [F('existing.txt')]);
        const mkdirCall = await triggerMkdirUncertainSetup(vmx, 'd4');
        vmx.settle(mkdirCall, { error: 'Timeout', uncertain: true });
        await vmx.drain();

        vmx.settle(vmx.pending('sftp-readdir')[0], { error: 'Permission denied' });
        await vmx.drain();

        assert.equal(vmx.toasts.length, 2);
        assert.equal(vmx.toasts[0].msg, expectedFirstToast);
        assert.equal(vmx.toasts[1].isErr, true);
        assert.equal(vmx.toasts[1].msg, refreshFailToast);
        assert.ok(!String(vmx.els.body.innerHTML).includes('加载中…'));
    }
});
