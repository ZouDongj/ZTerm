import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const CONTEXT_MENU_SRC = readFileSync(new URL('../src/renderer/context-menu.js', import.meta.url), 'utf8');
const F = (name, isDir = false) => ({ name, isDir, size: isDir ? 0 : 12, mtime: 0 });

function installRealContainerReset(el) {
    // sftp-vm.mjs models innerHTML as a plain string without clearing
    // children[]; clear children on innerHTML assignment locally here so
    // repeated path-bar edits, breadcrumb renders, and body renders match real DOM.
    let html = el.innerHTML;
    Object.defineProperty(el, 'innerHTML', {
        get() { return html; },
        set(v) {
            html = String(v);
            el.children.forEach(c => { c.parentElement = null; });
            el.children.length = 0;
        },
    });
}

async function loadTildeSftpVm() {
    const vmx = await loadSftpVm();
    installRealContainerReset(vmx.els.breadcrumb);
    installRealContainerReset(vmx.els.body);
    return vmx;
}

async function loadMenuSftpVm() {
    const vmx = await loadTildeSftpVm();
    vm.runInContext(CONTEXT_MENU_SRC, vmx.ctx, { filename: 'context-menu.js' });
    vmx.ctx.ContextMenu = vm.runInContext('ContextMenu', vmx.ctx);
    return vmx;
}

const plain = (v) => JSON.parse(JSON.stringify(v));

async function openOn(vmx, tabId, path, files = []) {
    const p = vmx.SFTP.open(tabId);
    await vmx.drain();
    const call = vmx.pending('sftp-open', k => k.args.tabId === tabId)[0];
    assert.ok(call, `sftp-open dispatched for ${tabId}`);
    vmx.settle(call, { path, files });
    await vmx.drain();
    await p;
}

async function editPathBarAndSubmit(vmx, typedValue) {
    const bar = vmx.ctx.document.getElementById('sftp-pathbar');
    assert.ok(bar, '#sftp-pathbar present');
    assert.equal(typeof bar.onclick, 'function', 'pathbar click handler bound');
    bar.onclick({ target: bar });
    const input = vmx.els.breadcrumb.querySelector('input');
    assert.ok(input, 'path edit input mounted');
    input.value = typedValue;
    input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
    await vmx.drain();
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

test('entering ~/rpmbuild/ via path bar adopts backend resolved path, updates breadcrumbs, and goUp goes to /home/alice', async () => {
    for (const startPath of ['/', '/var/log']) {
        const vmx = await loadTildeSftpVm();
        await openOn(vmx, 'sessA', startPath, []);

        await editPathBarAndSubmit(vmx, '  ~/rpmbuild/  ');
        const readdir = vmx.pending('sftp-readdir')[0];
        assert.ok(readdir, 'sftp-readdir invoked');
        assert.equal(readdir.args.path, '~/rpmbuild/', 'renderer forwards raw trimmed tilde path without duplicating expansion');

        vmx.settle(readdir, {
            path: '/home/alice/rpmbuild',
            files: [F('SPECS', true), F('app.spec', false)],
        });
        await vmx.drain();

        assert.equal(vmx.SFTP._path, '/home/alice/rpmbuild');
        assert.equal(vmx.SFTP._lastPath.sessA, '/home/alice/rpmbuild');
        const tabA = vmx.ctx.TabManager.tabs.find(t => t.tabId === 'sessA');
        assert.equal(tabA._sftpLastCwd?.path, '/home/alice/rpmbuild');

        const segTexts = vmx.els.breadcrumb.children
            .filter(c => c.classList.contains('seg') && !c.classList.contains('seg-root'))
            .map(c => c.textContent);
        assert.deepEqual(segTexts, ['home', 'alice', 'rpmbuild']);

        // Clicking the 'alice' breadcrumb segment navigates to '/home/alice'.
        const aliceSeg = vmx.els.breadcrumb.children.find(c => c.classList.contains('seg') && c.textContent === 'alice');
        assert.ok(aliceSeg, 'alice breadcrumb segment present');
        aliceSeg.dispatch('click', {});
        await vmx.drain();
        const segCall = vmx.pending('sftp-readdir')[0];
        assert.equal(segCall.args.path, '/home/alice');
        vmx.settle(segCall, { path: '/home/alice', files: [F('rpmbuild', true)] });
        await vmx.drain();
        assert.equal(vmx.SFTP._path, '/home/alice');

        // Navigate back via ~/rpmbuild/ and verify goUp() reaches /home/alice.
        await editPathBarAndSubmit(vmx, '~/rpmbuild/');
        vmx.settle(vmx.pending('sftp-readdir')[0], {
            path: '/home/alice/rpmbuild',
            files: [F('app.spec', false)],
        });
        await vmx.drain();

        vmx.SFTP.goUp();
        await vmx.drain();
        const upCall = vmx.pending('sftp-readdir')[0];
        assert.ok(upCall, 'goUp invokes sftp-readdir');
        assert.equal(upCall.args.path, '/home/alice');
        vmx.settle(upCall, { path: '/home/alice', files: [] });
        await vmx.drain();
        assert.equal(vmx.SFTP._path, '/home/alice');
    }
});

test('entering ~ and ~/ resolves to user home and chroot / stays at root without .. row', async () => {
    const vmx = await loadTildeSftpVm();
    await openOn(vmx, 'sessA', '/var/log', []);

    await editPathBarAndSubmit(vmx, '~');
    let rd = vmx.pending('sftp-readdir')[0];
    assert.equal(rd.args.path, '~');
    vmx.settle(rd, { path: '/home/alice', files: [F('rpmbuild', true)] });
    await vmx.drain();
    assert.equal(vmx.SFTP._path, '/home/alice');

    await editPathBarAndSubmit(vmx, '~/');
    rd = vmx.pending('sftp-readdir')[0];
    assert.equal(rd.args.path, '~/');
    vmx.settle(rd, { path: '/home/alice', files: [F('rpmbuild', true)] });
    await vmx.drain();
    assert.equal(vmx.SFTP._path, '/home/alice');

    // Chroot home "/" returned by backend keeps root clean.
    await editPathBarAndSubmit(vmx, '~');
    rd = vmx.pending('sftp-readdir')[0];
    assert.equal(rd.args.path, '~');
    vmx.settle(rd, { path: '/', files: [F('rpmbuild', true)] });
    await vmx.drain();
    assert.equal(vmx.SFTP._path, '/');
    assert.equal(
        rowItems(vmx).some(r => String(r.innerHTML).includes('>..<')),
        false,
        'chroot root must not render a parent .. row',
    );
});

test('upload, download, mkdir, rename, and remove after ~/rpmbuild/ target /home/alice/rpmbuild', async () => {
    const vmx = await loadMenuSftpVm();
    await openOn(vmx, 'sessA', '/', []);

    await editPathBarAndSubmit(vmx, '~/rpmbuild/');
    vmx.settle(vmx.pending('sftp-readdir')[0], {
        path: '/home/alice/rpmbuild',
        files: [F('app.spec', false)],
    });
    await vmx.drain();
    assert.equal(vmx.SFTP._path, '/home/alice/rpmbuild');

    // 1. Upload
    const up = vmx.SFTP.upload();
    await vmx.drain();
    vmx.settle(vmx.pending('show-open-dialog')[0], { canceled: false, filePaths: ['D:/local/pkg.spec'] });
    await vmx.drain();
    const uploadCall = vmx.pending('sftp-upload')[0];
    assert.equal(uploadCall.args.remotePath, '/home/alice/rpmbuild/pkg.spec');
    vmx.settle(uploadCall, {});
    await vmx.drain();
    vmx.settle(vmx.pending('sftp-readdir')[0], {
        path: '/home/alice/rpmbuild',
        files: [F('app.spec', false), F('pkg.spec', false)],
    });
    await vmx.drain();
    await up;

    // 2. Download via row click
    entryRow(vmx, 'app.spec').dispatch('click', {});
    await vmx.drain();
    vmx.settle(vmx.pending('show-save-dialog')[0], { canceled: false, filePath: 'D:/out/app.spec' });
    await vmx.drain();
    const dlCall = vmx.pending('sftp-download')[0];
    assert.equal(dlCall.args.remotePath, '/home/alice/rpmbuild/app.spec');
    vmx.settle(dlCall, { total: 12 });
    await vmx.drain();

    // 3. Mkdir
    vmx.SFTP.mkdir();
    const mkdirInput = vmx.ctx.document.getElementById('sftp-mkdir-row').querySelector('input');
    mkdirInput.value = 'BUILD';
    mkdirInput.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
    await vmx.drain();
    const mkCall = vmx.pending('sftp-mkdir')[0];
    assert.deepEqual(plain(mkCall.args), { tabId: 'sessA', base: '/home/alice/rpmbuild', name: 'BUILD' });
    vmx.settle(mkCall, { ok: true });
    await vmx.drain();
    vmx.settle(vmx.pending('sftp-readdir')[0], {
        path: '/home/alice/rpmbuild',
        files: [F('BUILD', true), F('app.spec', false), F('pkg.spec', false)],
    });
    await vmx.drain();

    // 4. Rename
    const renameRow = entryRow(vmx, 'app.spec');
    rightClick(renameRow);
    clickMenuItem(vmx, '重命名');
    const renameInput = renameRow.children.find(c => c.tagName === 'INPUT');
    renameInput.value = 'renamed.spec';
    renameInput.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
    await vmx.drain();
    const renCall = vmx.pending('sftp-rename')[0];
    assert.deepEqual(plain(renCall.args), {
        tabId: 'sessA',
        oldPath: '/home/alice/rpmbuild/app.spec',
        newPath: '/home/alice/rpmbuild/renamed.spec',
    });
    vmx.settle(renCall, { ok: true });
    await vmx.drain();
    vmx.settle(vmx.pending('sftp-readdir')[0], {
        path: '/home/alice/rpmbuild',
        files: [F('BUILD', true), F('pkg.spec', false), F('renamed.spec', false)],
    });
    await vmx.drain();

    // 5. Remove
    const confirms = [];
    vmx.ctx.showConfirm = (msg, onOk) => confirms.push(onOk);
    rightClick(entryRow(vmx, 'renamed.spec'));
    clickMenuItem(vmx, '删除');
    await vmx.drain();
    assert.equal(confirms.length, 1);
    confirms[0]();
    await vmx.drain();
    const rmCall = vmx.pending('sftp-remove')[0];
    assert.deepEqual(plain(rmCall.args), {
        tabId: 'sessA',
        path: '/home/alice/rpmbuild/renamed.spec',
        isDir: false,
    });
    vmx.settle(rmCall, { ok: true });
    await vmx.drain();
    vmx.settle(vmx.pending('sftp-readdir')[0], {
        path: '/home/alice/rpmbuild',
        files: [F('BUILD', true), F('pkg.spec', false)],
    });
    await vmx.drain();
});

test('pin and reconnectRestore operate on resolved /home/alice/rpmbuild after ~/rpmbuild/', async () => {
    for (const pinned of [false, true]) {
        const vmx = await loadTildeSftpVm();
        const tabA = vmx.ctx.TabManager.tabs.find(t => t.tabId === 'sessA');
        tabA.host = '10.0.0.10';
        tabA.port = 22;
        tabA.user = 'alice';
        tabA.sshProfileId = 'prof-a';
        tabA.connected = true;

        await openOn(vmx, 'sessA', '/var/log', []);
        await editPathBarAndSubmit(vmx, '~/rpmbuild/');
        vmx.settle(vmx.pending('sftp-readdir')[0], {
            path: '/home/alice/rpmbuild',
            files: [F('app.spec', false)],
        });
        await vmx.drain();

        if (pinned) {
            vmx.SFTP.togglePin();
            assert.equal(vmx.SFTP._pinnedPath.sessA, '/home/alice/rpmbuild');
            vmx.emit('sftp-cwd-changed', { tabId: 'sessA', cwd: '/tmp' });
            await vmx.drain();
            assert.equal(vmx.pending('sftp-readdir').length, 0, 'pinned path resists cwd follow');
        }

        // Disconnect and reconnect to sessA2.
        vmx.SFTP.prepareReconnect(tabA.id, 'sessA');
        tabA.tabId = 'sessA2';
        tabA.connected = true;
        vmx.SFTP.onSessionConnected(tabA, null, 'sessA2');
        const reopening = vmx.SFTP.open('sessA2');
        await vmx.drain();

        const restoreCall = vmx.pending('sftp-readdir', c => c.args.tabId === 'sessA2')[0];
        assert.ok(restoreCall, 'reconnect restore uses sftp-readdir');
        assert.equal(restoreCall.args.path, '/home/alice/rpmbuild');
        assert.equal(vmx.of('sftp-open').filter(c => c.args.tabId === 'sessA2').length, 0);
        vmx.settle(restoreCall, { path: '/home/alice/rpmbuild', files: [F('app.spec', false)] });
        await vmx.drain();
        await reopening;
        assert.equal(vmx.SFTP._path, '/home/alice/rpmbuild');
    }
});

test('failed ~/missing/ keeps prior _path, _lastPath, and listing intact', async () => {
    // 1. Live-channel Status error payload
    {
        const vmx = await loadTildeSftpVm();
        await openOn(vmx, 'sessA', '/var/log', [F('syslog', false)]);

        await editPathBarAndSubmit(vmx, '~/missing/');
        const rd = vmx.pending('sftp-readdir')[0];
        assert.equal(rd.args.path, '~/missing/');
        vmx.settle(rd, { error: 'No such file' });
        await vmx.drain();

        assert.equal(vmx.SFTP._path, '/var/log');
        assert.equal(vmx.SFTP._lastPath.sessA, '/var/log');
        const tabA = vmx.ctx.TabManager.tabs.find(t => t.tabId === 'sessA');
        assert.equal(tabA._sftpLastCwd?.path, '/var/log');
        assert.ok(vmx.toasts.some(t => t.isErr && t.msg.includes('No such file')));
        assert.ok(entryRow(vmx, 'syslog', false), 'previous listing remains visible');
        const segTexts = vmx.els.breadcrumb.children
            .filter(c => c.classList.contains('seg') && !c.classList.contains('seg-root'))
            .map(c => c.textContent);
        assert.deepEqual(segTexts, ['var', 'log']);
    }

    // 2. NoChannel invoke rejection
    {
        const vmx = await loadTildeSftpVm();
        await openOn(vmx, 'sessA', '/var/log', [F('syslog', false)]);

        await editPathBarAndSubmit(vmx, '~/missing/');
        vmx.fail(vmx.pending('sftp-readdir')[0], new Error('SFTP closed'));
        await vmx.drain();

        assert.equal(vmx.SFTP._path, '/var/log');
        assert.equal(vmx.SFTP._lastPath.sessA, '/var/log');
        assert.ok(vmx.toasts.some(t => t.isErr && t.msg.includes('SFTP closed')));
    }
});

test('superseded and stale ~/rpmbuild/ responses are ignored cleanly', async () => {
    // 1. Superseded by a newer navigation
    {
        const vmx = await loadTildeSftpVm();
        await openOn(vmx, 'sessA', '/var/log', []);

        const firstNav = vmx.SFTP.navigate('~/rpmbuild/');
        await vmx.drain();
        const firstCall = vmx.pending('sftp-readdir', c => c.args.path === '~/rpmbuild/')[0];
        assert.ok(firstCall);

        const secondNav = vmx.SFTP.navigate('/etc');
        await vmx.drain();
        const secondCall = vmx.pending('sftp-readdir', c => c.args.path === '/etc')[0];
        assert.ok(secondCall);

        vmx.settle(secondCall, { path: '/etc', files: [F('hosts', false)] });
        await vmx.drain();
        await secondNav;

        // Late arrival of first tilde navigation must not touch _path, _lastPath, or rows.
        vmx.settle(firstCall, { path: '/home/alice/rpmbuild', files: [F('stale.spec', false)] });
        await vmx.drain();
        await firstNav;

        assert.equal(vmx.SFTP._path, '/etc');
        assert.equal(vmx.SFTP._lastPath.sessA, '/etc');
        assert.deepEqual(vmx.SFTP._files.map(f => f.name), ['hosts']);
    }

    // 2. Panel rebound to sessB before sessA's tilde navigation settles
    {
        const vmx = await loadTildeSftpVm();
        await openOn(vmx, 'sessA', '/var/log', []);

        const tildeNav = vmx.SFTP.navigate('~/rpmbuild/');
        await vmx.drain();
        const tildeCall = vmx.pending('sftp-readdir', c => c.args.path === '~/rpmbuild/')[0];

        await openOn(vmx, 'sessB', '/srv/b', [F('b.txt', false)]);
        vmx.settle(tildeCall, { path: '/home/alice/rpmbuild', files: [F('stale.spec', false)] });
        await vmx.drain();
        await tildeNav;

        assert.equal(vmx.SFTP._tabId, 'sessB');
        assert.equal(vmx.SFTP._path, '/srv/b');
        assert.equal(vmx.SFTP._lastPath.sessA, '/var/log');
    }
});

test('sftp.js does not duplicate tilde expansion and stays compatible with non-tilde paths and { files }-only payloads', async () => {
    const vmx = await loadTildeSftpVm();
    await openOn(vmx, 'sessA', '/var/log', []);

    // Non-tilde forms pass through unmodified.
    for (const raw of ['~otheruser', '/tmp/~foo']) {
        await editPathBarAndSubmit(vmx, raw);
        const call = vmx.pending('sftp-readdir')[0];
        assert.equal(call.args.path, raw);
        vmx.settle(call, { files: [F('item', false)] });
        await vmx.drain();
        assert.equal(vmx.SFTP._path, raw, 'omitted path falls back cleanly to requested path');
    }

    // Backend resolved path is authoritative even if non-standard.
    await editPathBarAndSubmit(vmx, '~/rpmbuild/');
    const tildeCall = vmx.pending('sftp-readdir')[0];
    assert.equal(tildeCall.args.path, '~/rpmbuild/');
    vmx.settle(tildeCall, { path: '/custom/home/rpmbuild', files: [] });
    await vmx.drain();
    assert.equal(vmx.SFTP._path, '/custom/home/rpmbuild');
});
