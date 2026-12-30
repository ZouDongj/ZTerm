// Real src/renderer/host-bridge.js tests covering clipboard bridge semantics,
// invoke/send/events.listenNative, platform detection, getCurrentWindow,
// reference identity/mutability contracts, and legacy require/window shims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const bridgeSrc = readFileSync(new URL('../src/renderer/host-bridge.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/renderer.html', import.meta.url), 'utf8');

// Load the real host-bridge.js inside an isolated VM.
// defer: the Tauri core.invoke promise stays pending and exposes resolve/reject
// handles so tests can settle bridge writes out of order.
function loadBridge({ tauri = false, defer = false, navigator = undefined, internals = undefined, tauriWindow = undefined, eventListen = undefined } = {}) {
    const invokes = [];
    const writes = [];
    const richWrites = [];
    const warnings = [];
    const errors = [];
    const timers = [];
    const intervals = [];

    const makeInvoke = (source) => (cmd, payload) => {
        const call = { source, cmd, payload };
        invokes.push(call);
        if (!defer) return Promise.resolve('ok:' + cmd);
        return new Promise((resolve, reject) => {
            call.resolve = resolve;
            call.reject = reject;
        });
    };

    const windowObj = {
        open: (url, target) => ({ url, target }),
        Terminal: class TerminalStub {},
        FitAddon: { FitAddon: class FitAddonStub {} },
        WebglAddon: { WebglAddon: class WebglAddonStub {} },
        SearchAddon: { SearchAddon: class SearchAddonStub {} },
        ClipboardAddon: { ClipboardAddon: class ClipboardAddonStub {} },
        WebLinksAddon: { WebLinksAddon: class WebLinksAddonStub {} },
    };

    if (tauri) {
        windowObj.__TAURI__ = {
            core: { invoke: makeInvoke('tauri') },
            event: eventListen ? { listen: eventListen } : {},
        };
        if (tauriWindow) windowObj.__TAURI__.window = tauriWindow;
    }
    if (internals) {
        windowObj.__TAURI_INTERNALS__ = { invoke: makeInvoke('internals') };
    }

    const sandbox = {
        window: windowObj,
        navigator: navigator !== undefined ? navigator : {
            platform: 'Win32',
            userAgent: '',
            clipboard: {
                readText: () => Promise.resolve('browser read'),
                writeText: (text) => { writes.push(text); return Promise.resolve(); },
                write: (items) => { richWrites.push(items); return Promise.resolve(); },
            },
        },
        ClipboardItem: class { constructor(items) { this.items = items; } },
        Blob,
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error: (...args) => errors.push(args),
        },
        setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
        clearTimeout: (id) => { timers[id - 1] = null; },
        setInterval: (fn, delay) => { intervals.push({ fn, delay }); return intervals.length; },
        clearInterval: (id) => { intervals[id - 1] = null; },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(bridgeSrc, sandbox, { filename: 'renderer/host-bridge.js' });

    const bridge = windowObj.HostBridge;
    return {
        bridge,
        clipboard: bridge.clipboard,
        window: windowObj,
        invokes,
        writes,
        richWrites,
        warnings,
        errors,
        timers,
        intervals,
        makeInvoke,
    };
}

const drain = () => new Promise(resolve => setImmediate(resolve));
// Normalize VM-realm objects/arrays so node:assert/strict compares structure
// without failing on vm.Context's distinct Object.prototype / Array.prototype.
const cloneRealm = (v) => JSON.parse(JSON.stringify(v));

test('host-bridge.js has no dead typeof isTauri check and renderer.html loads it in order', () => {
    assert.ok(!/typeof\s+isTauri/.test(bridgeSrc), 'dead isTauri branch absent');
    const aliasIdx = html.indexOf('window.WebglAddon = window.TabbyWebgl;');
    const bridgeIdx = html.indexOf('<script src="renderer/host-bridge.js"></script>');
    const utilsIdx = html.indexOf('<script src="renderer/utils.js"></script>');
    assert.ok(aliasIdx > 0, 'xterm UMD alias remains intact in renderer.html');
    assert.ok(bridgeIdx > aliasIdx && bridgeIdx < utilsIdx,
        'renderer.html loads renderer/host-bridge.js after xterm UMD alias and before renderer/utils.js');
    assert.ok(!html.includes('ipc-polyfill.js'), 'renderer.html no longer references ipc-polyfill.js');
    assert.ok(!html.includes('const electronClipboard'), 'inline electronClipboard removed from renderer.html');
});

test('writeText detects __TAURI__ at call time, not at load time', () => {
    const { bridge, clipboard, window, invokes, writes, makeInvoke } = loadBridge();
    assert.equal(bridge.platform.isTauri(), false);
    // Inject __TAURI__ after host-bridge.js loaded, matching Tauri init script timing.
    window.__TAURI__ = { core: { invoke: makeInvoke('late') }, event: {} };
    assert.equal(bridge.platform.isTauri(), true);

    clipboard.writeText('selection');

    assert.equal(invokes.length, 1, 'the late-injected Tauri bridge is used');
    assert.equal(invokes[0].source, 'late');
    assert.equal(invokes[0].cmd, 'clipboard_write_text');
    assert.deepEqual(cloneRealm(invokes[0].payload), { args: [{ text: 'selection' }] });
    assert.deepEqual(writes, [], 'navigator.writeText is not used under Tauri');
});

test('writeText invokes the bridge synchronously, without a debounce', () => {
    const { clipboard, invokes, writes, timers } = loadBridge({ tauri: true });
    clipboard.writeText('a');

    assert.equal(invokes.length, 1, 'the backend write starts inside the call');
    assert.equal(invokes[0].cmd, 'clipboard_write_text');
    assert.deepEqual(cloneRealm(invokes[0].payload), { args: [{ text: 'a' }] });
    assert.equal(timers.length, 0, 'no deferred write is scheduled');
    assert.deepEqual(writes, [], 'navigator.writeText is not used while the bridge works');

    // A second selection must not be coalesced into a later trailing write.
    clipboard.writeText('ab');
    assert.equal(invokes.length, 2, 'every selection writes immediately');
    assert.deepEqual(cloneRealm(invokes[1].payload), { args: [{ text: 'ab' }] });
});

test('a rejection of an older bridge write does not overwrite a newer one', async () => {
    const { clipboard, invokes, writes, warnings } = loadBridge({ tauri: true, defer: true });
    clipboard.writeText('old selection');
    clipboard.writeText('new selection');
    assert.equal(invokes.length, 2);

    invokes[0].reject(new Error('ClipboardOccupied'));
    await drain();

    assert.deepEqual(writes, [], 'the superseded text never reaches the browser clipboard');
    assert.equal(warnings.length, 1, 'the bridge failure is observable in the console');
    assert.match(String(warnings[0][0]), /clipboard bridge write failed/);
});

test('a rejection of the latest bridge write falls back to the browser clipboard', async () => {
    const { clipboard, invokes, writes } = loadBridge({ tauri: true, defer: true });
    clipboard.writeText('fallback text');

    invokes[0].reject(new Error('ClipboardOccupied'));
    await drain();

    assert.deepEqual(writes, ['fallback text'], 'a failed backend write is not silent');
});

test('a direct bridge write supersedes an in-flight failure fallback', async () => {
    const { clipboard, invokes, writes } = loadBridge({ tauri: true, defer: true });
    clipboard.writeText('old selection');
    // The context menu and OSC 52 write the bridge directly and announce it.
    clipboard.noteDirectWrite();

    invokes[0].reject(new Error('ClipboardOccupied'));
    await drain();

    assert.deepEqual(writes, [], 'the older selection must not overwrite the direct write');
});

test('a rich-text write supersedes an in-flight failure fallback', async () => {
    const { clipboard, invokes, writes, richWrites } = loadBridge({ tauri: true, defer: true });
    clipboard.writeText('old selection');
    clipboard.write({ text: 'rich', html: '<b>rich</b>' });
    assert.equal(clipboard._writeSeq, 2, 'the rich-text write advanced the generation');
    assert.equal(richWrites.length, 1, 'rich-text ClipboardItem write issued');

    invokes[0].reject(new Error('ClipboardOccupied'));
    await drain();

    assert.deepEqual(writes, [], 'the older selection must not overwrite the rich-text write');
});

test('non-Tauri writeText goes straight to the browser clipboard without IPC', () => {
    const { clipboard, invokes, writes, timers } = loadBridge();
    clipboard.writeText('browser copy');

    assert.deepEqual(invokes, [], 'no backend command outside Tauri');
    assert.deepEqual(writes, ['browser copy'], 'the browser clipboard is written synchronously');
    assert.equal(timers.length, 0, 'no deferred write is scheduled');
});

test('HostBridge.invoke converts kebab-case, wraps args, falls back to __TAURI_INTERNALS__, and rejects when unavailable', async () => {
    const tauriRun = loadBridge({ tauri: true });
    assert.equal(await tauriRun.bridge.invoke('get-profiles', { a: 1 }, 2), 'ok:get_profiles');
    assert.equal(tauriRun.invokes[0].source, 'tauri');
    assert.equal(tauriRun.invokes[0].cmd, 'get_profiles');
    assert.deepEqual(cloneRealm(tauriRun.invokes[0].payload), { args: [{ a: 1 }, 2] });

    const internalsRun = loadBridge({ internals: true });
    assert.equal(await internalsRun.bridge.invoke('ping-host'), 'ok:ping_host');
    assert.equal(internalsRun.invokes[0].source, 'internals');
    assert.deepEqual(cloneRealm(internalsRun.invokes[0].payload), { args: [] });

    const missingRun = loadBridge();
    await assert.rejects(() => missingRun.bridge.invoke('ping-host'), /Tauri invoke not available/);
});

test('HostBridge.send routes args through invoke and logs rejections without throwing', async () => {
    const okRun = loadBridge({ tauri: true });
    okRun.bridge.send('pty-resize', { tabId: 't1', cols: 80, rows: 24 });
    assert.equal(okRun.invokes.length, 1);
    assert.equal(okRun.invokes[0].cmd, 'pty_resize');
    assert.deepEqual(cloneRealm(okRun.invokes[0].payload), { args: [{ tabId: 't1', cols: 80, rows: 24 }] });

    const failRun = loadBridge({ tauri: true, defer: true });
    failRun.bridge.send('window-close');
    failRun.invokes[0].reject(new Error('ipc down'));
    await drain();
    assert.equal(failRun.errors.length, 1);
    assert.match(String(failRun.errors[0][0]), /\[host-bridge\] send/);
});

test('HostBridge.events.listenNative preserves raw payload event shape and returns safe no-op unlisten when unavailable', async () => {
    const received = [];
    let unlistened = 0;
    const listen = (channel, handler) => {
        received.push({ channel, handler });
        return Promise.resolve(() => { unlistened++; });
    };
    const tauriRun = loadBridge({ tauri: true, eventListen: listen });
    const seen = [];
    const unlisten = await tauriRun.bridge.events.listenNative('tauri://drag-drop', (ev) => seen.push(ev));
    assert.equal(received[0].channel, 'tauri://drag-drop');
    received[0].handler({ payload: { paths: ['/tmp/a.txt'], position: { x: 10, y: 20 } } });
    assert.deepEqual(seen, [{ payload: { paths: ['/tmp/a.txt'], position: { x: 10, y: 20 } } }]);
    unlisten();
    assert.equal(unlistened, 1);

    const noEventRun = loadBridge({ tauri: true });
    const noopA = await noEventRun.bridge.events.listenNative('tauri://drag-leave', () => {});
    assert.equal(typeof noopA, 'function');
    assert.doesNotThrow(() => noopA());

    const noTauriRun = loadBridge();
    const noopB = await noTauriRun.bridge.events.listenNative('tauri://drag-over', () => {});
    assert.equal(typeof noopB, 'function');
    assert.doesNotThrow(() => noopB());
});

test('HostBridge.events.once fires once and live HostBridge.events.removeListener detaches on() without clobbering', async () => {
    const registrations = new Map(); // channel -> [{ handler, unlistened }]
    const listen = (channel, handler) => {
        const entry = { handler, unlistened: 0 };
        if (!registrations.has(channel)) registrations.set(channel, []);
        registrations.get(channel).push(entry);
        return Promise.resolve(() => {
            entry.unlistened += 1;
            const list = registrations.get(channel) || [];
            registrations.set(channel, list.filter((x) => x !== entry));
        });
    };
    const { bridge } = loadBridge({ tauri: true, eventListen: listen });

    const onceSeen = [];
    await bridge.events.once('one-shot', (_ev, payload) => onceSeen.push(payload));
    await drain();
    const onceEntry = registrations.get('one-shot')[0];
    onceEntry.handler({ payload: 'first' });
    assert.deepEqual(registrations.get('one-shot'), [], 'once detaches the Tauri listener after first delivery');
    assert.deepEqual(onceSeen, ['first']);
    assert.equal(onceEntry.unlistened, 1, 'once unlistens after its first event');

    const onSeen = [];
    const onCb = (_ev, payload) => onSeen.push(payload);
    await bridge.events.on('live-ch', onCb);
    await drain();
    const onEntry = registrations.get('live-ch')[0];
    onEntry.handler({ payload: 'a' });
    bridge.events.removeListener('live-ch', onCb);
    assert.deepEqual(registrations.get('live-ch'), [], 'removeListener detaches the live on() listener');
    assert.deepEqual(onSeen, ['a']);
    assert.equal(onEntry.unlistened, 1, 'removeListener invokes tracked unlisten handle');

    // A concurrent once() for the same (channel, callback) must not overwrite
    // the tracked on() unlisten handle in liveListeners.
    const sharedSeen = [];
    const sharedCb = (_ev, payload) => sharedSeen.push(payload);
    await bridge.events.on('shared-ch', sharedCb);
    await bridge.events.once('shared-ch', sharedCb);
    await drain();
    const [sharedOn, sharedOnce] = registrations.get('shared-ch');
    bridge.events.removeListener('shared-ch', sharedCb);
    assert.equal(sharedOn.unlistened, 1, 'removeListener still detaches the original on() handle');
    assert.equal(sharedOnce.unlistened, 0, 'live once() is not tracked in liveListeners');
    sharedOnce.handler({ payload: 'once-only' });
    assert.equal(sharedOnce.unlistened, 1, 'once() still self-unlistens on firing');
    assert.deepEqual(sharedSeen, ['once-only']);
});

test('HostBridge.platform resolves os/isTauri/getCurrentWindow dynamically and safely', () => {
    const winObj = { isMaximized: () => Promise.resolve(true) };
    const run = loadBridge({
        tauri: true,
        navigator: { platform: 'Win32', userAgent: '' },
        tauriWindow: { getCurrentWindow: () => winObj },
    });
    assert.equal(run.bridge.platform.os, 'win32');
    assert.equal('isWindows' in run.bridge.platform, false, 'redundant isWindows helper removed');
    assert.equal('detectPlatform' in run.bridge.platform, false, 'detectPlatform stays internal');
    assert.equal(run.bridge.platform.isTauri(), true);
    assert.equal(run.bridge.platform.getCurrentWindow(), winObj);

    // Dynamic lookup reflects late removal or throwing getCurrentWindow().
    run.window.__TAURI__.window.getCurrentWindow = () => { throw new Error('closed'); };
    assert.equal(run.bridge.platform.getCurrentWindow(), null);
    run.window.__TAURI__ = undefined;
    assert.equal(run.bridge.platform.isTauri(), false);
    assert.equal(run.bridge.platform.getCurrentWindow(), null);

    const linuxRun = loadBridge({ navigator: { platform: 'Linux x86_64', userAgent: '' } });
    assert.equal(linuxRun.bridge.platform.os, 'linux');
});

test('HostBridge preserves exact shared object references, mutable clipboard/ipcRenderer, frozen facade, and require compat', async () => {
    const { bridge, window, invokes, warnings } = loadBridge({ tauri: true });
    const electronMod = window.require('electron');

    assert.equal(Object.isFrozen(bridge), true, 'top-level HostBridge is frozen');
    assert.equal(Object.isFrozen(bridge.events), true, 'HostBridge.events is frozen');
    assert.equal(Object.isFrozen(bridge.platform), true, 'HostBridge.platform is frozen');
    assert.equal(Object.isFrozen(bridge.clipboard), false, 'HostBridge.clipboard stays mutable');

    // window.electron keeps its exact baseline shape ({ ipcRenderer });
    // clipboard and shell stay exposed through require('electron') and HostBridge.
    assert.deepEqual(Object.keys(window.electron), ['ipcRenderer']);
    assert.equal('clipboard' in window.electron, false);
    assert.equal('shell' in window.electron, false);
    assert.equal(electronMod.clipboard, bridge.clipboard, 'require("electron").clipboard === HostBridge.clipboard');
    assert.equal(typeof electronMod.shell.openExternal, 'function');
    assert.equal(window.electron.ipcRenderer, electronMod.ipcRenderer);
    assert.equal(window.path, bridge.platform.path);
    assert.equal(window.require('path'), bridge.platform.path);
    assert.equal(window.fs, bridge.platform.fs);
    assert.equal(window.require('fs'), bridge.platform.fs);
    assert.equal(window.process.env, bridge.platform.env);
    assert.equal(window.process.platform, bridge.platform.os);

    // _writeSeq mutates on the shared reference across all access paths.
    bridge.clipboard.noteDirectWrite();
    assert.equal(window.require('electron').clipboard._writeSeq, 1);

    // legacy ipcRenderer.send and invoke stay writable for E2E interception.
    const origSend = window.electron.ipcRenderer.send;
    let intercepted = null;
    window.electron.ipcRenderer.send = (ch, payload) => { intercepted = { ch, payload }; };
    window.require('electron').ipcRenderer.send('test-ch', { ok: true });
    assert.deepEqual(intercepted, { ch: 'test-ch', payload: { ok: true } });
    window.electron.ipcRenderer.send = origSend;

    const origInvoke = window.electron.ipcRenderer.invoke;
    const interceptedInvokes = [];
    window.electron.ipcRenderer.invoke = (cmd, payload) => {
        interceptedInvokes.push({ cmd, payload });
        return Promise.resolve('patched');
    };
    assert.equal(await window.require('electron').ipcRenderer.invoke('sample-cmd', { v: 1 }), 'patched');
    bridge.clipboard.writeText('patched-copy');
    await drain();
    assert.deepEqual(cloneRealm(interceptedInvokes), [
        { cmd: 'sample-cmd', payload: { v: 1 } },
        { cmd: 'clipboard-write-text', payload: { text: 'patched-copy' } },
    ]);
    assert.equal(invokes.length, 0, 'patched invoke intercepts both require(electron) and HostBridge.clipboard.writeText');
    window.electron.ipcRenderer.invoke = origInvoke;

    // @xterm/* UMD unwrapping and unknown module warning.
    assert.equal(window.require('@xterm/xterm').Terminal, window.Terminal);
    assert.equal(window.require('@xterm/addon-fit').FitAddon, window.FitAddon.FitAddon);
    assert.equal(window.require('@xterm/addon-webgl').WebglAddon, window.WebglAddon.WebglAddon);
    assert.equal(window.require('@xterm/addon-search').SearchAddon, window.SearchAddon.SearchAddon);
    assert.equal(window.require('@xterm/addon-clipboard').ClipboardAddon, window.ClipboardAddon.ClipboardAddon);
    assert.equal(window.require('@xterm/addon-web-links').WebLinksAddon, window.WebLinksAddon.WebLinksAddon);

    const unknown = window.require('nonexistent-pkg');
    assert.equal(typeof unknown, 'object');
    assert.ok(unknown !== null);
    assert.deepEqual(Object.keys(unknown), []);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /\[require-shim\] unknown module:/);
});
