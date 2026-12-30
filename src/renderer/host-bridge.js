// ZTerm HostBridge: single renderer seam for Tauri IPC, native events,
// clipboard bridging, platform/fs/path shims, and legacy require/electron globals.
// Loaded as a classic script (before renderer/utils.js) in an IIFE so no
// top-level const/let/class leaks into the shared page lexical scope.
(function() {
  function getTauri() {
    if (window.__TAURI__) return window.__TAURI__;
    // __TAURI_INTERNALS__ only provides invoke (no event.listen).
    return null;
  }

  // Tauri 2 uses snake_case Rust command names while renderer callers pass
  // Electron-style kebab-case names (get-profiles -> get_profiles, etc.).
  function kebabToSnake(cmd) {
    return cmd.replace(/-/g, '_');
  }

  function detectPlatform(nav) {
    var navPlatform = (nav && ((nav.userAgentData && nav.userAgentData.platform) || nav.platform || nav.userAgent)) || '';
    if (/^win/i.test(navPlatform) || /\bwindows\b|\bwin32\b|\bwin64\b/i.test(navPlatform)) return 'win32';
    if (/mac|darwin/i.test(navPlatform)) return 'darwin';
    if (/linux/i.test(navPlatform)) return 'linux';
    return 'unknown';
  }

  // Prefer __TAURI__.core.invoke and fall back to __TAURI_INTERNALS__.invoke.
  function doInvoke(cmd, args) {
    var tauriCmd = kebabToSnake(cmd);
    var t = getTauri();
    if (t && t.core && t.core.invoke) return t.core.invoke(tauriCmd, args);
    if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
      return window.__TAURI_INTERNALS__.invoke(tauriCmd, args);
    }
    return Promise.reject(new Error('Tauri invoke not available'));
  }

  // Wrap __TAURI__.event.listen directly, preserving the raw { payload } event
  // shape for native window events such as tauri://drag-*.
  function listenNative(channel, handler) {
    var t = getTauri();
    if (t && t.event && typeof t.event.listen === 'function') {
      return t.event.listen(channel, handler);
    }
    return Promise.resolve(function() {});
  }

  // Queue listeners registered before __TAURI__ injection and flush once ready.
  var eventQueue = new Map();
  var flushed = false;
  // channel -> Map(original callback -> unlisten fn). removeListener maps the
  // original callback back to Tauri's unlisten handle because on() wraps it.
  // If an event fires before the unlisten promise settles, the handle is
  // missing and the listener lingers as an inert no-op (callers guard done()
  // idempotently).
  var liveListeners = new Map();

  function flushQueue() {
    if (flushed) return;
    if (!getTauri()) return;
    flushed = true;
    console.log('[host-bridge] __TAURI__ ready, flushing', eventQueue.size, 'channels');
    // let (not var): each dispatch closure must bind ITS OWN channel — with
    // var every closure read the last loop value and queued events crossed
    // channels after the flush.
    for (let channel of eventQueue.keys()) {
      listenNative(channel, function(event) {
        var current = eventQueue.get(channel) || [];
        var remaining = [];
        for (var i = 0; i < current.length; i++) {
          try { current[i].callback({}, event.payload); } catch (e) { console.error('[host-bridge] cb', channel, e); }
          if (!current[i].once) remaining.push(current[i]);
        }
        eventQueue.set(channel, remaining);
      });
    }
  }

  function trackListener(channel, callback, unlisten) {
    var m = liveListeners.get(channel);
    if (!m) { m = new Map(); liveListeners.set(channel, m); }
    m.set(callback, unlisten);
  }

  function untrackListener(channel, callback) {
    var m = liveListeners.get(channel);
    if (!m) return null;
    var u = m.get(callback);
    if (u === undefined) return null;
    m.delete(callback);
    return u;
  }

  function bridgeInvoke(command) {
    var extraArgs = Array.prototype.slice.call(arguments, 1);
    return doInvoke(command, { args: extraArgs });
  }

  function bridgeSend(command) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (command === 'pty-create' && window.ZTermExecutionTrust) {
      window.ZTermExecutionTrust.startLocal(args[0], function(payload) {
        return doInvoke(command, { args: [payload] });
      }).catch(function(error) { console.error('[startup authorization]', error); });
      return;
    }
    if (command === 'pty-input' && window.ZTermDiagnostics && window.ZTermDiagnostics.enabled && args[0]) {
      var diagnosticInputId = window.ZTermDiagnostics.inputSent(args[0].tabId, args[0].data);
      if (diagnosticInputId != null) args[0] = Object.assign({}, args[0], { diagnosticInputId: diagnosticInputId });
    }
    // Always pass { args: [...] } — Tauri 2 ignores fields a command doesn't need.
    doInvoke(command, { args: args }).catch(function(e) {
      console.error('[host-bridge] send', command, e);
    });
  }

  var events = Object.freeze({
    on: function(channel, callback) {
      if (getTauri()) {
        var p = listenNative(channel, function(event) {
          try { callback({}, event.payload); } catch (e) { console.error('[host-bridge] on', channel, e); }
        });
        p.then(function(u) { if (typeof u === 'function') trackListener(channel, callback, u); });
        return p;
      }
      if (!eventQueue.has(channel)) eventQueue.set(channel, []);
      eventQueue.get(channel).push({ callback: callback, once: false });
      return Promise.resolve(function() {});
    },

    once: function(channel, callback) {
      if (getTauri()) {
        var fired = false;
        var removed = false;
        var unlisten = null;
        var detach = function() {
          if (unlisten) {
            var u = unlisten;
            unlisten = null;
            try { u(); } catch (e) { console.error('[host-bridge] once unlisten', channel, e); }
          }
        };
        listenNative(channel, function(event) {
          if (fired || removed) return;
          fired = true;
          untrackListener(channel, callback);
          try { callback({}, event.payload); } catch (e) { console.error(e); }
          detach();
        }).then(function(u) {
          if (typeof u !== 'function') return;
          unlisten = u;
          if (fired || removed) {
            detach();
          } else {
            trackListener(channel, callback, function() {
              removed = true;
              detach();
            });
          }
        });
        return Promise.resolve(function() {
          removed = true;
          untrackListener(channel, callback);
          detach();
        });
      }
      if (!eventQueue.has(channel)) eventQueue.set(channel, []);
      eventQueue.get(channel).push({ callback: callback, once: true });
      return Promise.resolve(function() {});
    },

    // Remove a callback registered via on()/once() in both pre-Tauri queued
    // and live Tauri-listener phases (once settled).
    removeListener: function(channel, callback) {
      var q = eventQueue.get(channel);
      if (q) eventQueue.set(channel, q.filter(function(x) { return x.callback !== callback; }));
      var u = untrackListener(channel, callback);
      if (u) {
        try { u(); } catch (e) { console.error('[host-bridge] removeListener', channel, e); }
      }
    },

    listenNative: listenNative,
  });

  // Minimal path shim (state.js uses path.join, utils.js uses path.basename/dirname).
  var pathShim = {
    join: function() { return Array.from(arguments).join('/').replace(/\/+/g, '/'); },
    basename: function(p) { return p.split(/[\\/]/).pop(); },
    dirname: function(p) { return p.split(/[\\/]/).slice(0, -1).join('/') || '.'; },
    extname: function(p) { var i = p.lastIndexOf('.'); return i < 0 ? '' : p.slice(i); },
    normalize: function(p) { return p.replace(/\\/g, '/'); },
    isAbsolute: function(p) { return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/'); },
    sep: '/',
  };

  // Minimal fs shim (utils.js uses fs.existsSync / fs.readFileSync / fs.writeFileSync).
  var fsShim = {
    existsSync: function() { return false; },
    readFileSync: function() { return ''; },
    writeFileSync: function() {},
    statSync: function() { return { isFile: function() { return false; }, isDirectory: function() { return false; } }; },
    mkdirSync: function() {},
    unlinkSync: function() {},
    renameSync: function() {},
    copyFileSync: function() {},
  };

  var env = { APPDATA: '', HOME: '', USERPROFILE: '', LOCALAPPDATA: '', TEMP: '' };
  var detectedOs = detectPlatform(typeof navigator !== 'undefined' ? navigator : null);

  var platform = Object.freeze({
    os: detectedOs,
    env: env,
    path: pathShim,
    fs: fsShim,
    isTauri: function() {
      var t = getTauri();
      return !!(t && t.event);
    },
    getCurrentWindow: function() {
      var t = getTauri();
      var tauriWindow = (t && t.window) || null;
      if (!tauriWindow || typeof tauriWindow.getCurrentWindow !== 'function') return null;
      try {
        return tauriWindow.getCurrentWindow() || null;
      } catch (e) {
        return null;
      }
    },
  });

  // Electron clipboard stub. Plain-text writes use the Tauri backend (Rust
  // arboard) when available; reads and rich-text writes use the browser
  // Clipboard API. Intentionally left mutable because _writeSeq increments at
  // runtime and tests/harnesses may inspect or patch methods on this reference.
  var clipboard = {
    // Monotonic generation of clipboard writes. A failed bridge write may only
    // fall back to the browser clipboard while no newer write has been issued:
    // WebView2 accepts that fallback outside a user gesture, so a late one
    // would silently restore stale contents.
    _writeSeq: 0,
    // A direct bridge write (context-menu copy, OSC 52) bypasses writeText;
    // advancing the generation keeps an older in-flight failure from
    // overwriting it through the fallback.
    noteDirectWrite: function() {
      clipboard._writeSeq++;
    },
    readText: function() { return ''; },
    readTextAsync: function() { return navigator.clipboard.readText(); },
    // Test __TAURI__ at call time because it may be injected after this script
    // loads. Selection auto-copy runs from selectionchange outside a user
    // gesture, where navigator.clipboard rejects but arboard works.
    writeText: function(text) {
      if (platform.isTauri()) {
        var seq = ++clipboard._writeSeq;
        legacyIpcRenderer.invoke('clipboard-write-text', { text: text }).catch(function(err) {
          console.warn('[ZTerm] clipboard bridge write failed:', err);
          // A newer write owns the clipboard now; leave its contents alone.
          if (clipboard._writeSeq !== seq) return;
          try { navigator.clipboard.writeText(text).catch(function() {}); } catch (e) {}
        });
        return;
      }
      clipboard._writeSeq++;
      try { navigator.clipboard.writeText(text).catch(function() {}); } catch (e) {}
    },
    write: function(data) {
      try {
        var items = {};
        if (data && data.text != null) items['text/plain'] = new Blob([data.text], { type: 'text/plain' });
        if (data && data.html != null) items['text/html'] = new Blob([data.html], { type: 'text/html' });
        if (items['text/plain'] || items['text/html']) {
          clipboard._writeSeq++;
          navigator.clipboard.write([new ClipboardItem(items)]).catch(function() {});
        }
      } catch (e) {
        // Fallback when ClipboardItem is unavailable (older WebView2): write plain text only.
        if (data && data.text != null) {
          clipboard._writeSeq++;
          try { navigator.clipboard.writeText(data.text); } catch (e2) {}
        }
      }
    },
  };

  var electronShell = {
    openExternal: function(url) { window.open(url, '_blank'); },
    showItemInFolder: function() {},
  };

  // Kept mutable because E2E tests temporarily wrap window.electron.ipcRenderer.send.
  var legacyIpcRenderer = {
    on: function(channel, callback) { return events.on(channel, callback); },
    once: function(channel, callback) { return events.once(channel, callback); },
    removeListener: function(channel, callback) { return events.removeListener(channel, callback); },
    send: function() { return bridgeSend.apply(null, arguments); },
    invoke: function() { return bridgeInvoke.apply(null, arguments); },
  };

  var hostBridge = Object.freeze({
    invoke: bridgeInvoke,
    send: bridgeSend,
    events: events,
    clipboard: clipboard,
    platform: platform,
  });

  window.HostBridge = hostBridge;
  window.electron = {
    ipcRenderer: legacyIpcRenderer,
  };
  window.path = pathShim;
  window.fs = fsShim;
  window.process = { env: env, platform: detectedOs };

  // The addon UMD factory returns { FitAddon: class } and is assigned to window.FitAddon directly, so unwrap it.
  window.require = function(name) {
    if (name === 'electron') {
      return {
        ipcRenderer: legacyIpcRenderer,
        clipboard: clipboard,
        shell: electronShell,
      };
    }
    if (name === 'fs') return fsShim;
    if (name === 'path') return pathShim;
    if (name === '@xterm/xterm') return { Terminal: window.Terminal };
    if (name === '@xterm/addon-fit') return { FitAddon: window.FitAddon.FitAddon };
    if (name === '@xterm/addon-webgl') return { WebglAddon: window.WebglAddon.WebglAddon };
    if (name === '@xterm/addon-search') return { SearchAddon: window.SearchAddon.SearchAddon };
    if (name === '@xterm/addon-clipboard') return { ClipboardAddon: window.ClipboardAddon.ClipboardAddon };
    if (name === '@xterm/addon-web-links') return { WebLinksAddon: window.WebLinksAddon.WebLinksAddon };
    console.warn('[require-shim] unknown module:', name);
    return {};
  };

  console.log('[host-bridge] installed, __TAURI__ ' + (getTauri() ? 'ready' : 'pending'));

  // Poll until __TAURI__ is injected (Tauri's withGlobalTauri injects via initialization script, possibly slightly later).
  if (!getTauri()) {
    var attempts = 0;
    var timer = setInterval(function() {
      attempts++;
      if (getTauri()) {
        clearInterval(timer);
        flushQueue();
      } else if (attempts > 100) {
        clearInterval(timer);
        console.error('[host-bridge] __TAURI__ not available after 10s');
      }
    }, 100);
  } else {
    flushQueue();
  }
})();
