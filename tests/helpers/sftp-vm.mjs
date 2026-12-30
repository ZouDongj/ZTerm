// SFTP-specific VM harness for tests/sftp-ownership.test.mjs (batch 06).
// Loads the REAL renderer stack through the shared tests/helpers/renderer-vm.mjs
// seam, then runs the REAL sftp-progress-ring.js, sftp-path.js,
// transfer-manager.js, and sftp.js into the same context. Only the
// environment is faked:
// - DOM elements for the SFTP panel and transfer flyout (minimal mkEl shapes).
// - ipcRenderer.invoke replaced with a deferred controller: every invoke is
//   recorded ({cmd, args}) and settles ONLY when the test resolves/rejects it,
//   so async orderings are deterministic (no timers, no real IPC, no SSH).
// - showToast / formatSize / formatDate recorded stubs.
// - webUtils.getPathForFile shim so the REAL Electron drop handler reaches the
//   real _handleDroppedPaths with synthetic paths; the folder guard's
//   local-path-stat auto-answers "not a directory" (staged overrides via
//   statAnswers) so drop tests drive the real guard.
// Backend events are dispatched through the shared seam's __emit (the same
// channel/payload path host-bridge delivers). Effects only ever name SYNTHETIC
// sessions (sessA/sessB) and synthetic paths — no real SSH, files, dialogs or
// clipboard.
//
// Fake-DOM modeling note (same as the shared seam): assigning .innerHTML only
// sets the string property; "rendered now" is asserted on rows APPENDED after a
// mark (children.slice(mark)), and error/empty states set via innerHTML on the
// string.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadVm } from './renderer-vm.mjs';

const sftpProgressRingSrc = readFileSync(new URL('../../src/renderer/sftp-progress-ring.js', import.meta.url), 'utf8');
const sftpPathSrc = readFileSync(new URL('../../src/renderer/sftp-path.js', import.meta.url), 'utf8');
const transferManagerSrc = readFileSync(new URL('../../src/renderer/transfer-manager.js', import.meta.url), 'utf8');
const sftpSrc = readFileSync(new URL('../../src/renderer/sftp.js', import.meta.url), 'utf8');

// Two macrotask hops; each lets the whole pending microtask queue drain first.
export function drain() {
    return new Promise(r => setImmediate(r)).then(() => new Promise(r => setImmediate(r)));
}

// loadSftpVm defaults to append-only innerHTML for older tests; opt into
// installRealContainerReset(el) when testing repeated path-bar, breadcrumb, or
// body re-renders that rely on innerHTML clearing existing children.
export function installRealContainerReset(el) {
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

export async function openOn(vmx, tabId, path, files = []) {
    const p = vmx.SFTP.open(tabId);
    await vmx.drain();
    const call = vmx.pending('sftp-open', k => k.args.tabId === tabId)[0];
    if (!call) throw new Error(`expected sftp-open for ${tabId}`);
    vmx.settle(call, { path, files });
    await vmx.drain();
    await p;
}

export function rowItems(vmx) {
    return vmx.els.body.children.filter(c => c.classList.contains('sftp-item'));
}

export function entryRow(vmx, name, isDir = false) {
    return rowItems(vmx).find(r => {
        const hasDl = r.children.some(c => c.classList && c.classList.contains('sftp-item-dl'));
        return hasDl === !isDir && String(r.innerHTML || '').includes(name);
    });
}

export function rightClick(target) {
    target.dispatch('contextmenu', {
        preventDefault() {},
        stopPropagation() {},
        clientX: 40,
        clientY: 40,
        target,
    });
}

export function clickMenuItem(vmx, label) {
    const menu = vmx.ctx.document.getElementById('app-context-menu');
    if (!menu) throw new Error('context menu not mounted');
    const item = menu.children.find(c => String(c.textContent || '') === label);
    if (!item) throw new Error(`menu item "${label}" not found`);
    item.dispatch('click', { preventDefault() {}, stopPropagation() {} });
}

export async function loadSftpVm({ tauri = false } = {}) {
    const ctx = loadVm();
    const tauriListeners = new Map();
    if (tauri) {
        ctx.window.devicePixelRatio = 1;
        ctx.window.__TAURI__ = {
            event: {
                listen: (ch, handler) => {
                    tauriListeners.set(ch, handler);
                    return Promise.resolve(() => { tauriListeners.delete(ch); });
                },
            },
        };
    }
    const emitNative = (ch, payload) => {
        const handler = tauriListeners.get(ch);
        if (!handler) throw new Error(`no native Tauri listener registered for ${ch}`);
        handler({ payload });
    };

    // Recorded stubs sftp.js needs beyond the shared seam.
    const toasts = [];
    ctx.formatSize = (n) => `${n}B`;
    ctx.formatDate = () => 'D';
    ctx.showToast = (msg, isErr) => toasts.push({ msg: String(msg), isErr: !!isErr });

    // Static SFTP/transfer DOM ids the product code reaches.
    const mk = (id) => { const el = ctx.document.createElement('div'); el.id = id; ctx.document.body.appendChild(el); return el; };
    // INPUT elements the product code creates (breadcrumb path edit) call
    // setSelectionRange/select, which the seam's minimal elements lack.
    // The seam's innerHTML is a plain string property, so markup-authored
    // children never materialize; model just what the product code queries:
    // an <input> inside an assigned innerHTML becomes a real child element
    // and tag-name lookups find it (the mkdir row reaches its input this way).
    const origCreateElement = ctx.document.createElement;
    ctx.document.createElement = (tag) => {
        const el = origCreateElement.call(ctx.document, tag);
        if (String(tag || '').toLowerCase() === 'input') {
            el.setSelectionRange = () => {};
            el.select = () => {};
        }
        let html = '';
        Object.defineProperty(el, 'innerHTML', {
            get() { return html; },
            set(v) {
                html = String(v);
                const m = /<input[^>]*class="([^"]*)"/.exec(html);
                if (m && !el.children.some(c => c.tagName === 'INPUT')) {
                    const input = ctx.document.createElement('input');
                    input.className = m[1];
                    el.appendChild(input);
                }
                // Materialize the row's name span (what the rename editor
                // swaps in place); textContent carries the unescaped name.
                const sm = /<span class="sftp-item-name">([\s\S]*?)<\/span>/.exec(html);
                if (sm && !el.children.some(c => c.classList && c.classList.contains('sftp-item-name'))) {
                    const span = ctx.document.createElement('span');
                    span.className = 'sftp-item-name';
                    span.textContent = sm[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
                    el.appendChild(span);
                }
            },
        });
        const elQuerySelector = el.querySelector;
        el.querySelector = (sel) => sel === 'input'
            ? (el.children.find(c => c.tagName === 'INPUT') || null)
            : elQuerySelector.call(el, sel);
        return el;
    };
    mk('sftp-conn');
    const breadcrumb = mk('sftp-breadcrumb');
    // The address-bar double-click gesture binds #sftp-pathbar at render.
    mk('sftp-pathbar');
    const body = mk('sftp-body');
    mk('sftp-pin-btn');
    // The width-drag IIFE resolves #sftp-resize against #main-area at load.
    mk('sftp-resize');
    const overlay = mk('overlay-sftp');
    const transferBtn = mk('transfer-btn');
    const count = ctx.document.createElement('span'); count.className = 'transfer-count'; transferBtn.appendChild(count);
    mk('transfer-panel');
    mk('transfer-window');
    mk('transfer-panel-body');
    mk('transfer-header-count');
    mk('transfer-header-actions');

    // The drag-and-drop IIFE resolves `#overlay-sftp .sftp-window` at load
    // time; the shared seam's querySelector only supports class-chain
    // selectors, so stage the window element and special-case that ONE
    // selector in this helper (the shared seam itself is untouched).
    const sftpWin = ctx.document.createElement('div');
    sftpWin.className = 'sftp-window';
    overlay.appendChild(sftpWin);
    const origQuerySelector = ctx.document.querySelector;
    ctx.document.querySelector = (sel) =>
        sel === '#overlay-sftp .sftp-window' ? sftpWin : origQuerySelector.call(ctx.document, sel);
    // Electron drop path: files carry a .path the shim maps through.
    ctx.webUtils = { getPathForFile: (f) => (f && f.path) || '' };

    // Controllable invoke bus: records every call, settles only on demand —
    // except the drop folder-guard's local-path-stat, which models the fake
    // FILESYSTEM rather than backend session state: it auto-answers "not a
    // directory" so file drops flow straight through, while folder scenarios
    // stage their own answers via statAnswers ({isDir:true} or {error}).
    const calls = [];
    const statAnswers = [];
    ctx.ipcRenderer.invoke = (cmd, args) => new Promise((resolve, reject) => {
        if (cmd === 'local-path-stat') {
            const answer = statAnswers.length ? statAnswers.shift() : { isDir: false, isFile: true };
            calls.push({ cmd, args, resolve: null, reject: null, settled: true });
            if (answer && answer.error) reject(new Error(answer.error));
            else resolve(answer);
            return;
        }
        calls.push({ cmd, args, resolve, reject, settled: false });
    });

    // Run the REAL sftp-progress-ring.js + sftp-path.js + transfer-manager.js + sftp.js in the shared global lexical environment.
    vm.runInContext(sftpProgressRingSrc, ctx, { filename: 'sftp-progress-ring.js' });
    vm.runInContext(sftpPathSrc, ctx, { filename: 'sftp-path.js' });
    vm.runInContext(transferManagerSrc, ctx, { filename: 'transfer-manager.js' });
    vm.runInContext(sftpSrc, ctx, { filename: 'sftp.js' });
    const SFTP = vm.runInContext('SFTP', ctx);
    const TransferManager = vm.runInContext('TransferManager', ctx);

    // Synthetic SSH sessions in the real TabManager registry (labels only).
    ctx.TabManager.tabs.push({ id: 'tabA', tabId: 'sessA', name: 'Host A', type: 'ssh' });
    ctx.TabManager.tabs.push({ id: 'tabB', tabId: 'sessB', name: 'Host B', type: 'ssh' });
    ctx.TabManager.activeId = 'tabA';

    const pending = (cmd, filter) => calls.filter(c => c.cmd === cmd && !c.settled && (!filter || filter(c)));
    const settle = (call, value) => { call.settled = true; call.resolve(value); };
    const fail = (call, err) => { call.settled = true; call.reject(err instanceof Error ? err : new Error(String(err))); };
    const of = (cmd) => calls.filter(c => c.cmd === cmd);
    // Backend event through the REAL ipcRenderer.on handlers (host-bridge shape).
    const emit = (ch, payload) => ctx.__emit(ch, payload);

    return {
        ctx, SFTP, TransferManager, toasts,
        els: { body, breadcrumb, overlay, sftpWin },
        calls, pending, settle, fail, of, emit, drain, statAnswers,
        tauriListeners, emitNative,
    };
}
