// Regression tests for GitHub Issue #83:
// Restart-restore scrollback replay (e.g. `yum install` progress bars) used to
// write saved output into a fresh 80-col Terminal before FitAddon resized it to
// the live width. Wide CR-redrawn lines wrapped across rows at 80 cols, so CR
// returned to the wrapped continuation row instead of the line start; once fit
// widened the grid back, xterm reflowed the wrapped fragments onto the same
// line separated by spaces.
//
// Exercises REAL vendored src/vendor/xterm.js + REAL restore-content.js,
// unicode-width.js, terminal.js, tabs.js, ipc.js and main.js (saveConfig).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const require = createRequire(import.meta.url);
require('../src/vendor/xterm.js');
const BundledTerminal = globalThis.TabbyXterm.Terminal;
const { wcwidth, installOn } = require('../src/renderer/unicode-width.js');
const {
    replayPayload,
    inferReplayCols,
    resolveReplayDimensions,
    normalizeReplayCols,
    normalizeReplayRows,
    MAX_REPLAY_COLS,
} = require('../src/renderer/restore-content.js');

const src = name => readFileSync(new URL('../src/renderer/' + name, import.meta.url), 'utf8');

function displayWidth(text) {
    let w = 0;
    for (let i = 0; i < text.length;) {
        const cp = text.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        const cw = wcwidth(cp);
        if (cw > 0) w += cw;
    }
    return w;
}

// Build realistic CentOS/RHEL `yum install` progress-bar output formatted for
// `cols` terminal columns (multiple CR-overwritten `#` ticks per package,
// optionally with Chinese labels whose glyphs occupy 2 display cells each).
function buildYumInstallStream(cols, { chinese = false, clearBarOnComplete = false } = {}) {
    const packages = [
        'libexample-core-1.2.3-4.el7_9.x86_64',
        'glibc-common-2.17-326.el7_9.x86_64',
        'openssl-libs-1.0.2k-26.el7_9.x86_64',
    ];
    const action = chinese ? '  正在安装    : ' : '  Installing : ';
    let raw = '';
    packages.forEach((pkg, idx) => {
        const prefix = action + pkg + ' ';
        const suffix = ` ${idx + 1}/${packages.length}`;
        const inner = cols - displayWidth(prefix) - displayWidth(suffix) - 2;
        assert.ok(inner >= 20, `test stream cols=${cols} must leave room for a progress bar`);
        for (const pct of [0.25, 0.55, 0.85, 1.0]) {
            const filled = Math.round(inner * pct);
            raw += '\r' + prefix + '[' + '#'.repeat(filled) + ' '.repeat(inner - filled) + ']' + suffix;
        }
        if (clearBarOnComplete) {
            const pad = Math.max(1, cols - displayWidth(action + pkg) - displayWidth(suffix));
            raw += '\r' + action + pkg + ' '.repeat(pad) + suffix;
        }
        raw += '\r\n';
    });
    return raw;
}

function nonEmptyBufferLines(term) {
    const buf = term.buffer.active;
    const lines = [];
    for (let y = 0; y < buf.length; y++) {
        const line = buf.getLine(y);
        const text = line ? line.translateToString(true) : '';
        if (text) lines.push({ y, isWrapped: !!line.isWrapped, text });
    }
    return lines;
}

function writeAsync(term, data) {
    return new Promise(resolve => term.write(data, resolve));
}

function settleWrites(term) {
    return new Promise(resolve => term.write('', resolve));
}

// Harness mounting REAL vendored xterm + REAL restore-content + unicode-width +
// terminal.js + tabs.js + ipc.js + saveConfig, with a controllable viewport grid.
function createRestoreHarness({ viewportCols = 130, viewportRows = 35 } = {}) {
    const ctx = loadVm();
    vm.runInContext(src('tab-serialize.js'), ctx, { filename: 'tab-serialize.js' });
    vm.runInContext(src('restore-content.js'), ctx, { filename: 'restore-content.js' });
    vm.runInContext(src('unicode-width.js'), ctx, { filename: 'unicode-width.js' });
    ctx.window.__unicodeWidth = ctx.__unicodeWidth;
    ctx.applyHighlight = data => data;
    ctx._settingsConfig.restoreLocalContent = true;
    ctx.ClipboardAddon = class { activate() {} dispose() {} };
    ctx.WebglAddon = class { activate() {} dispose() {} onContextLoss() {} };
    ctx._createWebLinksAddon = () => ({ activate() {}, dispose() {} });

    const mainSrc = src('main.js');
    vm.runInContext(
        mainSrc.slice(mainSrc.indexOf('function saveConfig()'), mainSrc.indexOf('setInterval(() => { saveConfig(); }')),
        ctx,
        { filename: 'main.js' },
    );

    const viewport = { cols: viewportCols, rows: viewportRows };
    const createdTerms = [];

    // Real vendored xterm with synthetic DOM element attachment so fitAddon and
    // visibility checks (parentElement.clientWidth > 0) work like WebView2.
    ctx.Terminal = class extends BundledTerminal {
        constructor(opts) {
            super(opts);
            createdTerms.push(this);
        }
        open(parent) {
            const el = ctx.document.createElement('div');
            el.classList.add('xterm');
            parent.appendChild(el);
            Object.defineProperty(this, 'element', { value: el, configurable: true });
        }
        focus() {}
    };

    // FitAddon backed by the harness's live viewport size whenever the terminal's
    // wrap is visible (active class -> non-zero clientWidth/Height).
    ctx.FitAddon = class {
        activate(term) { this._term = term; }
        dispose() {}
        proposeDimensions() {
            const parent = this._term?.element?.parentElement;
            if (!parent || parent.clientWidth <= 0 || parent.clientHeight <= 0) return undefined;
            return { cols: viewport.cols, rows: viewport.rows };
        }
        fit() {
            const dim = this.proposeDimensions();
            if (!dim || !this._term) return;
            if (this._term.cols !== dim.cols || this._term.rows !== dim.rows) {
                this._term.resize(dim.cols, dim.rows);
            }
        }
    };

    // Keep wrap/inner visibility tied to `.active` (matching app.css:
    // `.term-wrap { display: none }`, `.term-wrap.active { display: flex }`).
    const origCreateWrap = ctx.createTermWrap;
    ctx.createTermWrap = function (tab) {
        const res = origCreateWrap(tab);
        Object.defineProperty(res.inner, 'clientWidth', {
            get() { return res.wrap.parentElement && res.wrap.classList.contains('active') ? viewport.cols * 9 : 0; },
        });
        Object.defineProperty(res.inner, 'clientHeight', {
            get() { return res.wrap.parentElement && res.wrap.classList.contains('active') ? viewport.rows * 20 : 0; },
        });
        return res;
    };

    // Register profiles listener capture so tests can drive real TabManager.init()
    // restore with saved `lastTabs` payloads.
    let profilesHandler = null;
    ctx.ipcRenderer.once = (ch, fn) => { if (ch === 'profiles') profilesHandler = fn; };
    const savedPayloads = [];
    ctx.ipcRenderer.invoke = (cmd, payload) => {
        if (cmd === 'get-local-shells') return Promise.resolve([]);
        if (cmd === 'save-last-tabs') {
            savedPayloads.push(payload);
            return Promise.resolve();
        }
        return Promise.resolve({});
    };

    return {
        ctx,
        viewport,
        createdTerms,
        savedPayloads,
        async restoreLastTabs(lastTabs) {
            ctx.TabManager.init();
            assert.ok(profilesHandler, 'TabManager.init registered the profiles handler');
            await profilesHandler({}, { profiles: [], sshProfiles: [], lastTabs });
        },
        disposeAll() {
            for (const term of createdTerms) {
                try { term.dispose(); } catch {}
            }
        },
    };
}

// ── 1. Direct real-xterm reproduction proof ──────────────────────────────────

test('repro proof: replaying 130-col yum install at 80 cols then widening merges progress bars onto one line, while replaying at resolved cols matches live', async t => {
    const raw = buildYumInstallStream(130);
    const replay = replayPayload(raw);

    // Live 130-col reference
    const liveTerm = new BundledTerminal({ cols: 130, rows: 30, scrollback: 1000, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, raw);
    const liveLines = nonEmptyBufferLines(liveTerm);
    assert.equal(liveLines.length, 3, 'live 130-col session renders 3 separate package lines');

    // Pre-fix broken path: fresh 80-col terminal parses replay, then fit widens to 130
    const buggyTerm = new BundledTerminal({ cols: 80, rows: 30, scrollback: 1000, allowProposedApi: true });
    installOn(buggyTerm);
    t.after(() => buggyTerm.dispose());
    await writeAsync(buggyTerm, replay);
    buggyTerm.resize(130, 30);
    const buggyLines = nonEmptyBufferLines(buggyTerm);
    assert.ok(buggyLines.length > 3, 'pre-fix 80->130 replay leaks wrapped intermediate progress frames');
    assert.ok(
        buggyLines.some(l => (l.text.match(/#+\s+.*#+/g) || []).length > 0),
        'pre-fix 80->130 replay merges distinct ### progress blocks onto the same line separated by spaces',
    );

    // Fixed path: replay at resolved width (130), then keep/resize to 130
    const resolved = resolveReplayDimensions({ savedCols: 130, savedRows: 30, replay, charWidth: wcwidth });
    assert.equal(resolved.cols, 130);
    const fixedTerm = new BundledTerminal({ cols: resolved.cols, rows: resolved.rows, scrollback: 1000, allowProposedApi: true });
    installOn(fixedTerm);
    t.after(() => fixedTerm.dispose());
    await writeAsync(fixedTerm, replay);
    const fixedLines = nonEmptyBufferLines(fixedTerm);
    assert.deepEqual(
        fixedLines.map(l => l.text),
        liveLines.map(l => l.text),
        'replaying at resolved cols reproduces the live 130-col output exactly',
    );
    assert.ok(fixedLines.every(l => !l.isWrapped), 'every completed package stays on its own unwrapped line');
});

// ── 2. Full persistence -> restart restore roundtrip (active tab) ────────────

test('active tab roundtrip: pty-output capture -> saveConfig -> restart restore -> applyFit preserves yum progress lines', async t => {
    const raw = buildYumInstallStream(130, { clearBarOnComplete: true });

    // Session 1: capture at 130x35
    const s1 = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => s1.disposeAll());
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'CentOS', type: 'ssh', host: '10.0.0.1', port: 22, user: 'root', connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'ssh_1');
    s1.ctx.__tq.advance(50);
    assert.equal(tab1.term.cols, 130);
    assert.equal(tab1.term.rows, 35);

    s1.ctx.__emit('pty-output', { tabId: 'ssh_1', data: raw });
    await settleWrites(tab1.term);
    const liveLines = nonEmptyBufferLines(tab1.term).map(l => l.text);
    assert.equal(liveLines.length, 3);
    assert.ok(liveLines.every(l => !l.includes('#')), 'live 130-col CentOS yum cleared intermediate # bars on completion');

    await s1.ctx.saveConfig();
    assert.equal(s1.savedPayloads.length, 1);
    const persisted = s1.savedPayloads[0];
    assert.equal(persisted[0].contentCols, 130);
    assert.equal(persisted[0].contentRows, 35);

    // Session 2: restart restore with the persisted lastTabs payload
    const s2 = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => s2.disposeAll());
    await s2.restoreLastTabs(persisted);
    const restoredTab = s2.ctx.TabManager.tabs[0];
    assert.equal(restoredTab._contentCols, 130);
    assert.equal(restoredTab._contentRows, 35);

    s2.ctx.wireTerminal(restoredTab, 'ssh_2');
    await settleWrites(restoredTab.term);
    s2.ctx.__tq.advance(50);

    assert.equal(restoredTab.term.cols, 130);
    assert.equal(restoredTab.term._ztermNeedsPostReplayFit, false);
    const restoredLines = nonEmptyBufferLines(restoredTab.term);
    assert.deepEqual(restoredLines.map(l => l.text), liveLines, 'restored active tab matches live 130-col output with zero leaked # bars');
});

// ── 3. Resized narrower between quit and restart (including mid-replay fit race) ─

test('resized narrower on restart (130 -> 95 cols): replays at 130 before fitting to 95, even if fit fires mid-replay', async t => {
    const raw = buildYumInstallStream(130);
    const h = createRestoreHarness({ viewportCols: 95, viewportRows: 28 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([{
        name: 'CentOS', type: 'local', command: 'bash.exe', args: [],
        content: raw, contentCols: 130, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.ptyBuffers.local_1 = 'live-after-replay\r\n';

    // Wire while rAF runs synchronously inside loadVm: _syncFitAndReportSize
    // runs BEFORE xterm's async WriteBuffer finishes parsing `replay`.
    h.ctx.wireTerminal(tab, 'local_1');
    assert.equal(tab.term._ztermReplayPending, true, 'replay is queued asynchronously');
    assert.equal(tab.term.cols, 130, 'terminal starts at captured 130 cols for replay');

    // Simulate aggressive fits firing while replay is still queued
    h.ctx._syncFitAndReportSize(tab, null);
    h.ctx.__tq.advance(50);
    assert.equal(tab.term.cols, 130, 'mid-replay fit must not shrink cols before replay parses');

    // Backend resize reported during pending replay uses the real 95x28 viewport,
    // never the temporary 130-col replay width.
    const earlyResizes = h.ctx.__sends.filter(s => s.cmd === 'pty-resize');
    assert.ok(earlyResizes.length >= 1);
    assert.ok(
        earlyResizes.every(s => s.payload.cols === 95 && s.payload.rows === 28),
        'early pty-resize reports real live viewport (95x28), not temporary replay width',
    );

    // Let xterm finish parsing replay -> callback clears guard and fits to 95x28 -> live output parses at 95
    await settleWrites(tab.term);
    assert.equal(tab.term._ztermReplayPending, false);
    assert.equal(tab.term.cols, 95, 'terminal fits to narrowed 95-col viewport once replay completes');
    assert.equal(tab.term.rows, 28);

    const lines = nonEmptyBufferLines(tab.term);
    // Each of the 3 130-col completed lines wraps cleanly onto 2 rows at 95 cols (= 6 rows),
    // plus 'live-after-replay' on its own row = 7 non-empty lines total.
    const installingHeaders = lines.filter(l => l.text.includes('Installing :'));
    assert.equal(installingHeaders.length, 3, 'exactly 3 package lines exist (zero duplicated progress frames)');
    assert.ok(
        lines.every(l => (l.text.match(/Installing :/g) || []).length <= 1),
        'no single row contains multiple concatenated Installing frames',
    );
    assert.equal(lines[lines.length - 1].text, 'live-after-replay', 'queued live output follows replay cleanly');
});

// ── 4. Resized wider between quit and restart (120 -> 160 cols) ──────────────

test('resized wider on restart (120 -> 160 cols): replays cleanly at 120 then fits to 160', async t => {
    const raw = buildYumInstallStream(120);
    const h = createRestoreHarness({ viewportCols: 160, viewportRows: 40 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([{
        name: 'Wide', type: 'local', command: 'bash.exe', args: [],
        content: raw, contentCols: 120, contentRows: 30,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_1');
    assert.equal(tab.term.cols, 120, 'starts replay at captured 120 cols');

    await settleWrites(tab.term);
    assert.equal(tab.term.cols, 160, 'fits up to 160 cols after replay completes');
    assert.equal(tab.term.rows, 40);

    const lines = nonEmptyBufferLines(tab.term);
    assert.equal(lines.length, 3, 'all 3 completed yum bars stay on 3 separate lines');
    assert.ok(lines.every(l => !l.isWrapped));
});

// ── 5. Background restored tab BEFORE being visited ──────────────────────────

test('background restored tab replays at saved 130 cols while hidden, and fits cleanly on first switchTo', async t => {
    const raw = buildYumInstallStream(130);
    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'Active', type: 'local', command: 'powershell.exe', args: [], content: '' },
        { name: 'BgSSH', type: 'ssh', host: '10.0.0.2', port: 22, user: 'root', content: raw, contentCols: 130, contentRows: 35 },
    ]);
    const [activeTab, bgTab] = h.ctx.TabManager.tabs;
    assert.equal(h.ctx.TabManager.activeId, activeTab.id);

    // Wire active tab first, then background tab while hidden (display:none, clientWidth === 0)
    h.ctx.wireTerminal(activeTab, 'local_1');
    h.ctx.__tq.advance(50);
    assert.equal(activeTab.term.cols, 100);

    h.ctx.wireTerminal(bgTab, 'ssh_bg');
    assert.equal(bgTab.term.cols, 130, 'hidden background tab initializes at saved 130 cols');
    await settleWrites(bgTab.term);

    // Even BEFORE visiting bgTab, its buffer has 3 clean unwrapped package lines
    const beforeVisit = nonEmptyBufferLines(bgTab.term);
    assert.equal(beforeVisit.length, 3, 'hidden background tab has 3 clean lines before first visit');
    assert.ok(beforeVisit.every(l => !l.isWrapped));

    // Visiting bgTab fits it cleanly to the current 100-col viewport
    h.ctx.TabManager.switchTo(bgTab.id);
    h.ctx.__tq.advance(20);
    assert.equal(bgTab.term.cols, 100);
    assert.equal(bgTab.term.rows, 30);
    const afterVisit = nonEmptyBufferLines(bgTab.term);
    assert.equal(
        afterVisit.filter(l => l.text.includes('Installing :')).length,
        3,
        'no duplicated frames after switching to background tab and fitting to 100 cols',
    );
});

// ── 6. Legacy saved configs WITHOUT stored contentCols / contentRows ─────────

test('legacy config without contentCols (active tab, Chinese yum CJK width): replays at live viewport width and saved contentCols handles narrowing', async t => {
    const zhRaw = buildYumInstallStream(125, { chinese: true });

    // 6a: Active tab at matching 125-col viewport (no saved contentCols)
    const hSame = createRestoreHarness({ viewportCols: 125, viewportRows: 32 });
    t.after(() => hSame.disposeAll());
    await hSame.restoreLastTabs([{
        name: 'LegacyActive', type: 'local', command: 'bash.exe', args: [],
        content: zhRaw,
    }]);
    const tSame = hSame.ctx.TabManager.tabs[0];
    assert.equal(tSame._contentCols, undefined);
    hSame.ctx.wireTerminal(tSame, 'local_same');
    assert.equal(tSame.term.cols, 125, 'legacy active restore adopts matching 125-col viewport');
    await settleWrites(tSame.term);
    const sameLines = nonEmptyBufferLines(tSame.term);
    assert.equal(sameLines.length, 3, 'legacy active Chinese yum restores cleanly to 3 lines');
    assert.ok(sameLines.every(l => !l.isWrapped && l.text.includes('正在安装')));

    // 6b: Active tab narrowed to 90 cols on restart (no saved contentCols):
    // standalone inferReplayCols still accounts for CJK width (125), but legacy
    // restore replays directly at live viewport width (90) without widening.
    assert.equal(inferReplayCols(zhRaw, wcwidth), 125, 'standalone inferReplayCols accounts for CJK width');
    const hNarrow = createRestoreHarness({ viewportCols: 90, viewportRows: 24 });
    t.after(() => hNarrow.disposeAll());
    await hNarrow.restoreLastTabs([{
        name: 'LegacyNarrow', type: 'local', command: 'bash.exe', args: [],
        content: zhRaw,
    }]);
    const tNarrow = hNarrow.ctx.TabManager.tabs[0];
    hNarrow.ctx.wireTerminal(tNarrow, 'local_narrow');
    assert.equal(tNarrow.term.cols, 90, 'legacy narrowed restore uses live 90-col viewport directly without inferReplayCols widening');
    await settleWrites(tNarrow.term);
    assert.equal(tNarrow.term.cols, 90);
    assert.equal(tNarrow.term._ztermNeedsPostReplayFit, false);

    // 6c: New-format save with stored contentCols=125 narrowed to 90 cols replays at 125 then fits cleanly
    const hSavedNarrow = createRestoreHarness({ viewportCols: 90, viewportRows: 24 });
    t.after(() => hSavedNarrow.disposeAll());
    await hSavedNarrow.restoreLastTabs([{
        name: 'SavedNarrow', type: 'local', command: 'bash.exe', args: [],
        content: zhRaw, contentCols: 125, contentRows: 32,
    }]);
    const tSavedNarrow = hSavedNarrow.ctx.TabManager.tabs[0];
    hSavedNarrow.ctx.wireTerminal(tSavedNarrow, 'local_saved_narrow');
    assert.equal(tSavedNarrow.term.cols, 125, 'stored contentCols=125 replays at exact saved width');
    await settleWrites(tSavedNarrow.term);
    assert.equal(tSavedNarrow.term.cols, 90, 'fits to narrowed 90 cols after replay finishes');
    const narrowLines = nonEmptyBufferLines(tSavedNarrow.term);
    assert.equal(
        narrowLines.filter(l => l.text.includes('正在安装')).length,
        3,
        'zero duplicated CJK progress frames when narrowed from 125 to 90 with stored cols',
    );
});

test('legacy config without contentCols (background tab): uses default 80 cols before active sibling wires and borrows sibling viewport after', async t => {
    const raw = buildYumInstallStream(135);
    const h = createRestoreHarness({ viewportCols: 135, viewportRows: 35 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'SlowActive', type: 'ssh', host: '10.0.0.1', port: 22, user: 'root', content: '' },
        { name: 'FastBgYum', type: 'local', command: 'bash.exe', args: [], content: raw },
        { name: 'BgCupAfterActive', type: 'local', command: 'bash.exe', args: [], content: '\x1b[1;110HRIGHT_COL\r\n' },
        { name: 'BgYumAfterActive', type: 'local', command: 'bash.exe', args: [], content: raw },
    ]);
    const [activeTab, bgYum, bgCup, bgYumAfter] = h.ctx.TabManager.tabs;

    // FastBgYum wires BEFORE activeTab has a terminal: no saved dims or sibling
    // viewport exist yet, so it keeps xterm's default 80 cols (never widens via
    // inferReplayCols) and fits to 135x35 on first visit.
    h.ctx.wireTerminal(bgYum, 'local_bg_yum');
    assert.equal(bgYum.term.cols, 80, 'hidden legacy tab keeps default 80 cols when no sibling viewport exists');
    await settleWrites(bgYum.term);
    assert.equal(bgYum.term._ztermNeedsPostReplayFit, true);

    // Now activeTab wires and fits to 135x35; hidden legacy tabs borrow sibling viewport
    h.ctx.wireTerminal(activeTab, 'ssh_active');
    h.ctx.__tq.advance(50);
    h.ctx.wireTerminal(bgCup, 'local_bg_cup');
    assert.equal(bgCup.term.cols, 135, 'hidden legacy tab borrows fitted active sibling viewport (135 cols)');
    await settleWrites(bgCup.term);
    const cupLine = bgCup.term.buffer.active.getLine(0).translateToString(true);
    assert.equal(cupLine.indexOf('RIGHT_COL'), 109, 'CUP col 110 lands at 0-based index 109');

    h.ctx.wireTerminal(bgYumAfter, 'local_bg_yum_after');
    assert.equal(bgYumAfter.term.cols, 135, 'hidden legacy yum tab borrows fitted active sibling viewport (135 cols)');
    await settleWrites(bgYumAfter.term);
    const yumAfterLines = nonEmptyBufferLines(bgYumAfter.term);
    assert.equal(yumAfterLines.length, 3);
    assert.ok(yumAfterLines.every(l => !l.isWrapped));

    // Visiting FastBgYum fits it cleanly to the 135x35 viewport
    h.ctx.TabManager.switchTo(bgYum.id);
    h.ctx.__tq.advance(20);
    assert.equal(bgYum.term.cols, 135);
    assert.equal(bgYum.term.rows, 35);
});

test('legacy config inference handles CHA (CSI G), multi-line CUU (CSI A), and legacy array content', async t => {
    // Progress bar using CSI 2K + CSI 1G instead of bare CR
    const chaRaw = 'Downloading alpha ' + '#'.repeat(95) + ' 50%'
        + '\x1b[2K\x1b[1GDownloading alpha ' + '#'.repeat(95) + ' 100%\r\n';
    assert.equal(inferReplayCols(chaRaw, wcwidth), 117);

    // Multi-line progress bar using CSI 1A (CUU)
    const cuuRaw = 'Pkg A ' + '#'.repeat(100) + '  50%\r\n'
        + 'Pkg B ' + '#'.repeat(100) + '  30%'
        + '\x1b[1A\rPkg A ' + '#'.repeat(100) + ' 100%\r\n'
        + 'Pkg B ' + '#'.repeat(100) + ' 100%\r\n';
    assert.equal(inferReplayCols(cuuRaw, wcwidth), 111);

    const term = new BundledTerminal({ cols: inferReplayCols(cuuRaw, wcwidth), rows: 24, scrollback: 100, allowProposedApi: true });
    t.after(() => term.dispose());
    await writeAsync(term, replayPayload(cuuRaw));
    const lines = nonEmptyBufferLines(term).map(l => l.text);
    assert.deepEqual(lines, [
        'Pkg A ' + '#'.repeat(100) + ' 100%',
        'Pkg B ' + '#'.repeat(100) + ' 100%',
    ]);

    // Legacy array format still joins cleanly
    const h = createRestoreHarness({ viewportCols: 120, viewportRows: 30 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{ name: 'OldArray', type: 'local', command: 'bash.exe', args: [], content: ['line one', 'line two'] }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_arr');
    await settleWrites(tab.term);
    assert.deepEqual(nonEmptyBufferLines(tab.term).map(l => l.text), ['line one', 'line two']);
});

// ── 7. Persistence invariants, bounds, and safety guards ─────────────────────

test('saveConfig preserves contentCols/contentRows only when content is persisted, including unwired background tabs', async t => {
    const h = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'UnwiredBg', type: 'ssh', host: '10.0.0.9', port: 22, user: 'root', content: 'saved\r\n', contentCols: 132, contentRows: 42 },
    ]);
    // Quit before UnwiredBg ever receives ssh-connecting / wireTerminal (tab.term is still null)
    await h.ctx.saveConfig();
    const saved = h.savedPayloads[0];
    assert.equal(saved[0].content, 'saved\r\n');
    assert.equal(saved[0].contentCols, 132, 'unwired restored tab retains saved contentCols across restart');
    assert.equal(saved[0].contentRows, 42, 'unwired restored tab retains saved contentRows across restart');

    // Turning restoreLocalContent off strips content AND contentCols/contentRows
    h.ctx._settingsConfig.restoreLocalContent = false;
    await h.ctx.saveConfig();
    const savedOff = h.savedPayloads[1];
    assert.equal(savedOff[0].content, '');
    assert.equal('contentCols' in savedOff[0], false, 'contentCols is omitted when restoreLocalContent is off');
    assert.equal('contentRows' in savedOff[0], false, 'contentRows is omitted when restoreLocalContent is off');
});

test('split entry and collapse clear _contentCols and _contentRows with _contentBuffer', async t => {
    const h = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => h.disposeAll());
    h.ctx.TabManager._restored = true;
    const tab = { id: 't_split', name: 'Local', type: 'local', command: 'bash.exe', args: [], connected: true };
    h.ctx.TabManager.tabs.push(tab);
    h.ctx.TabManager.activeId = tab.id;
    h.ctx.wireTerminal(tab, 'local_1');
    h.ctx.__tq.advance(50);
    h.ctx.__emit('pty-output', { tabId: 'local_1', data: 'before split\r\n' });
    assert.equal(tab._contentCols, 130);
    assert.equal(tab._contentRows, 35);

    // First split clears capture buffer and saved capture dimensions
    h.ctx.TabManager.addPaneRelativeTo(tab, 'r');
    assert.equal(tab._contentBuffer, '');
    assert.equal(tab._contentCols, undefined);
    assert.equal(tab._contentRows, undefined);

    // Seed stale metadata and verify split collapse clears it too
    const [p1, p2] = h.ctx.getAllPanes(tab);
    p2.tabId = 'local_2';
    h.ctx.wireTerminalToPane(tab, p2);
    tab._contentBuffer = 'stale';
    tab._contentCols = 130;
    tab._contentRows = 35;
    h.ctx.TabManager._extractPaneToTab(tab.id, p1.id);
    assert.equal(tab._contentBuffer, '');
    assert.equal(tab._contentCols, undefined);
    assert.equal(tab._contentRows, undefined);
});

test('bounds and guards: corrupt dims, pathological CR lines, narrow redraws, plain logs, and mid-replay dispose', async t => {
    // Normalization & clamping
    assert.equal(normalizeReplayCols(-10), null);
    assert.equal(normalizeReplayCols(1), null);
    assert.equal(normalizeReplayCols(NaN), null);
    assert.equal(normalizeReplayCols('120'), null);
    assert.equal(normalizeReplayCols(999999), MAX_REPLAY_COLS);
    assert.equal(normalizeReplayRows(0), null);
    assert.equal(normalizeReplayRows(999999), 200);

    // Pathological single-line CR payload is clamped to MAX_REPLAY_COLS (no OOM)
    assert.equal(inferReplayCols('a'.repeat(50000) + '\rb'), MAX_REPLAY_COLS);

    // Plain long log lines (CRLF terminated, no in-place redraw) do not inflate replay cols
    assert.equal(inferReplayCols('x'.repeat(300) + '\r\n' + 'y'.repeat(250) + '\r\n'), 0);

    // Narrow CR redraw on a hidden legacy tab never shrinks below default 80 cols
    assert.deepEqual(
        resolveReplayDimensions({ replay: 'a'.repeat(40) + '\r' + 'b'.repeat(40) + '\r\n' }),
        { cols: null, rows: null },
    );

    // Mid-replay terminal disposal must not throw or send pty-resize for the disposed session
    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'Closing', type: 'local', command: 'bash.exe', args: [],
        content: buildYumInstallStream(130), contentCols: 130, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_closing');
    const term = tab.term;
    assert.equal(term._ztermReplayPending, true);
    h.ctx.__sends.length = 0;
    term.dispose();
    // Wait a tick for any queued timers/callbacks to drain safely
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(h.ctx.__sends.filter(s => s.cmd === 'pty-resize').length, 0);
});

test('wide-col replay preserves display-only security invariants (OSC/DCS/queries stripped, epilogue resets state)', async t => {
    const raw = '\x1b]52;c;?\x07\x1b[6n\x1b[c\x1bP$qm\x1b\\\x1b[2;6r\x1b[?25l'
        + buildYumInstallStream(130);
    const h = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'SecureWide', type: 'local', command: 'bash.exe', args: [],
        content: raw, contentCols: 130, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_sec');
    await settleWrites(tab.term);
    assert.deepEqual(
        h.ctx.__sends.filter(s => s.cmd === 'pty-input'),
        [],
        'no query or OSC 52 reply may be emitted during wide replay',
    );
    const coreBuf = tab.term._core._bufferService.buffer;
    assert.equal(coreBuf.scrollTop, 0, 'epilogue resets DECSTBM scrollTop');
    assert.equal(coreBuf.scrollBottom, tab.term.rows - 1, 'epilogue resets DECSTBM scrollBottom');
    assert.equal(nonEmptyBufferLines(tab.term).length, 3, 'yum bars still restore cleanly');
});

test('multi-chunk large yum replay (>60KB) resists mid-replay fit attempts until WriteBuffer finishes', async t => {
    const chunk = buildYumInstallStream(135);
    const largeRaw = chunk.repeat(40);
    assert.ok(largeRaw.length > 60000, 'large replay spans multiple xterm WriteBuffer batches');

    const h = createRestoreHarness({ viewportCols: 90, viewportRows: 26 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'LargeYum', type: 'local', command: 'bash.exe', args: [],
        content: largeRaw, contentCols: 135, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_large');
    assert.equal(tab.term._ztermReplayPending, true);
    assert.equal(tab.term.cols, 135);

    // Fire repeated fits while multi-batch write is in flight
    h.ctx._fitWithScroll(tab.term, tab.fitAddon, tab.term.element.parentElement);
    h.ctx.__tq.advance(50);
    assert.equal(tab.term.cols, 135, 'multi-chunk replay stays at 135 cols until complete');

    await settleWrites(tab.term);
    assert.equal(tab.term._ztermReplayPending, false);
    assert.equal(tab.term._ztermNeedsPostReplayFit, false);
    assert.equal(tab.term.cols, 90, 'fits to narrowed 90 cols once all replay batches finish');
    const lines = nonEmptyBufferLines(tab.term);
    assert.ok(
        lines.every(l => (l.text.match(/Installing :/g) || []).length <= 1),
        'no row has concatenated Installing progress frames across the entire large replay',
    );
});

// ── 8. B1: No unfitted replay-dim leaks & first-visit pty-resize symmetry ────

test('B1: hidden restored tabs never leak temporary 512/stale 180 replay cols to pty-resize or _contentCols across all resize paths', async t => {
    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'Active', type: 'local', command: 'powershell.exe', args: [], content: '' },
        { name: 'BgPathological', type: 'ssh', host: '10.0.0.10', port: 22, user: 'root', content: 'x'.repeat(2000) + '\rshort\r\n', contentCols: 512, contentRows: 30 },
        { name: 'BgStaleWide', type: 'ssh', host: '10.0.0.11', port: 22, user: 'root', content: buildYumInstallStream(180), contentCols: 180, contentRows: 45 },
        { name: 'BgLegacyUnfitted', type: 'ssh', host: '10.0.0.12', port: 22, user: 'root', content: 'legacy-line\r\n' },
    ]);
    const [activeTab, bg512, bg180, bgLegacy] = h.ctx.TabManager.tabs;
    h.ctx.wireTerminal(activeTab, 'local_act');
    h.ctx.__tq.advance(50);

    h.ctx.__sends.length = 0;
    h.ctx.wireTerminal(bg512, 'ssh_512');
    h.ctx.wireTerminal(bg180, 'ssh_180');
    h.ctx.wireTerminal(bgLegacy, 'ssh_legacy');
    assert.equal(bg512.term.cols, MAX_REPLAY_COLS);
    assert.equal(bg180.term.cols, 180);
    assert.equal(bgLegacy.term.cols, 100);
    assert.equal(bg512.term._ztermNeedsPostReplayFit, true);
    assert.equal(bg180.term._ztermNeedsPostReplayFit, true);
    assert.equal(bgLegacy.term._ztermNeedsPostReplayFit, true);

    // Exercise all 4 resize leak sites while all background tabs stay hidden:
    // 1) replay callback, 2) _syncFitAndReportSize, 3) _scheduleSettleResize (320ms), 4) 1s fallback
    h.ctx._syncFitAndReportSize(bg512, null);
    h.ctx._syncFitAndReportSize(bg180, null);
    h.ctx._syncFitAndReportSize(bgLegacy, null);
    h.ctx._scheduleSettleResize(bg512);
    h.ctx._scheduleSettleResize(bg180);
    h.ctx._scheduleSettleResize(bgLegacy);
    await settleWrites(bg512.term);
    await settleWrites(bg180.term);
    await settleWrites(bgLegacy.term);
    // Run _syncFitAndReportSize again post-replay while still hidden
    h.ctx._syncFitAndReportSize(bg512, null);
    h.ctx._syncFitAndReportSize(bg180, null);
    h.ctx._syncFitAndReportSize(bgLegacy, null);
    h.ctx.__tq.advance(1200);

    const leakedResizes = h.ctx.__sends.filter(
        s => s.cmd === 'pty-resize' && (s.payload.tabId === 'ssh_512' || s.payload.tabId === 'ssh_180' || s.payload.tabId === 'ssh_legacy'),
    );
    assert.deepEqual(leakedResizes, [], 'hidden unfitted replay tabs must never emit temporary 512, stale 180, or unfitted legacy cols to pty-resize');

    // Background output arriving while unfitted must not persist unfitted term.cols into _contentCols or saveConfig
    h.ctx.__emit('pty-output', { tabId: 'ssh_legacy', data: 'motd line\r\n' });
    assert.equal(bgLegacy._contentCols, undefined, 'unfitted hidden tab must not record unfitted term.cols as _contentCols');
    h.ctx.__emit('pty-output', { tabId: 'ssh_512', data: 'motd 512\r\n' });
    assert.deepEqual(
        JSON.parse(JSON.stringify(bg512._contentColSegments)),
        [{ offset: 0, cols: 512, rows: 30 }],
        'unfitted 512-col hidden tab must not append a live segment while unfitted',
    );
    await h.ctx.saveConfig();
    const persistedLegacy = h.savedPayloads[0].find(e => e.name === 'BgLegacyUnfitted');
    assert.equal('contentCols' in persistedLegacy, false, 'saveConfig must not persist unfitted term.cols for hidden legacy tab');

    // _referenceViewportSize must never borrow unfitted replay term.cols (e.g. 512)
    const unfittedActive = {
        id: 't_unfit', type: 'local',
        term: { cols: 512, rows: 30, _ztermNeedsPostReplayFit: true, element: { parentElement: { clientWidth: 900, clientHeight: 600 } } },
    };
    const prevTabs = h.ctx.TabManager.tabs;
    const prevActive = h.ctx.TabManager.activeId;
    h.ctx.TabManager.tabs = [unfittedActive];
    h.ctx.TabManager.activeId = unfittedActive.id;
    assert.equal(h.ctx._referenceViewportSize({ id: 'other' }), null, '_referenceViewportSize skips unfitted replay cols even when visible');
    unfittedActive.term._ztermNeedsPostReplayFit = false;
    const refAfterFit = h.ctx._referenceViewportSize({ id: 'other' });
    assert.deepEqual({ cols: refAfterFit?.cols, rows: refAfterFit?.rows }, { cols: 512, rows: 30 }, 'once fitted, _referenceViewportSize can use term dims');
    h.ctx.TabManager.tabs = prevTabs;
    h.ctx.TabManager.activeId = prevActive;

    // Visiting BgPathological fits to live 100x30, clears guard, and reports real 100x30
    h.ctx.TabManager.switchTo(bg512.id);
    h.ctx.__tq.advance(20);
    assert.equal(bg512.term.cols, 100);
    assert.equal(bg512.term.rows, 30);
    assert.equal(bg512.term._ztermNeedsPostReplayFit, false);
    const visitResizes = h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_512');
    assert.ok(visitResizes.some(s => s.payload.cols === 100 && s.payload.rows === 30), 'first visit sends real fitted 100x30');
    assert.ok(visitResizes.every(s => s.payload.cols === 100 && s.payload.rows === 30), 'never sends 512 cols');
});

test('B1: hidden restored tab with savedCols === viewportCols explicitly sends pty-resize on first switchTo even when fit() is a no-op', async t => {
    const h = createRestoreHarness({ viewportCols: 130, viewportRows: 35 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'Active', type: 'local', command: 'powershell.exe', args: [], content: '' },
        { name: 'BgExactMatch', type: 'ssh', host: '10.0.0.12', port: 22, user: 'root', content: buildYumInstallStream(130), contentCols: 130, contentRows: 35 },
    ]);
    const [activeTab, bgTab] = h.ctx.TabManager.tabs;
    h.ctx.wireTerminal(activeTab, 'local_act');
    h.ctx.__tq.advance(50);

    h.ctx.__sends.length = 0;
    h.ctx.wireTerminal(bgTab, 'ssh_exact');
    h.ctx._syncFitAndReportSize(bgTab, null);
    h.ctx._scheduleSettleResize(bgTab);
    await settleWrites(bgTab.term);
    h.ctx.__tq.advance(1200);

    assert.equal(bgTab.term.cols, 130);
    assert.equal(bgTab.term.rows, 35);
    assert.equal(bgTab.term._ztermNeedsPostReplayFit, true);
    assert.deepEqual(
        h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_exact'),
        [],
        'no pty-resize sent while tab stays hidden',
    );

    // First visit: fit() is a no-op (130x35 === 130x35) so term.onResize will not fire,
    // yet _fitWithScroll must explicitly send pty-resize(130, 35) so SSH leaves 80x24.
    let onResizeFired = 0;
    bgTab.term.onResize(() => { onResizeFired++; });
    h.ctx.TabManager.switchTo(bgTab.id);
    h.ctx.__tq.advance(20);

    assert.equal(onResizeFired, 0, 'fit() was a no-op because saved dims already matched viewport');
    assert.equal(bgTab.term._ztermNeedsPostReplayFit, false);
    const resizes = h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_exact');
    assert.deepEqual(
        resizes.map(s => [s.payload.cols, s.payload.rows]),
        [[130, 35]],
        'first visible visit explicitly reports 130x35 to backend even when fit() is a no-op',
    );
});

// ── 9. B2: Deferred post-replay fit recovery & SFTP predictive resize guard ──

test('B2: visible replay finishing during TabManager._maximizing recovers via deferred retry once maximizing clears', async t => {
    const h = createRestoreHarness({ viewportCols: 95, viewportRows: 28 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([{
        name: 'Maximizing', type: 'local', command: 'bash.exe', args: [],
        content: buildYumInstallStream(130), contentCols: 130, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.TabManager._maximizing = true;
    h.ctx.wireTerminal(tab, 'local_max');
    assert.equal(tab.term.cols, 130);

    // Replay completes while maximizing is still active: immediate fit is suppressed,
    // _ztermNeedsPostReplayFit remains true, and bounded retry is armed.
    await settleWrites(tab.term);
    assert.equal(tab.term._ztermReplayPending, false);
    assert.equal(tab.term._ztermNeedsPostReplayFit, true);
    assert.equal(tab.term.cols, 130, 'fit remains deferred while _maximizing is true');

    // Advance 2 retry ticks while still maximizing -> still deferred
    h.ctx.__tq.advance(100);
    assert.equal(tab.term.cols, 130);
    assert.equal(tab.term._ztermNeedsPostReplayFit, true);

    // Clear maximizing -> next retry tick recovers, fits to 95x28, and reports pty-resize
    h.ctx.__sends.length = 0;
    h.ctx.TabManager._maximizing = false;
    h.ctx.__tq.advance(50);

    assert.equal(tab.term.cols, 95, 'deferred retry fits terminal once _maximizing clears');
    assert.equal(tab.term.rows, 28);
    assert.equal(tab.term._ztermNeedsPostReplayFit, false);
    assert.ok(
        h.ctx.__sends.some(s => s.cmd === 'pty-resize' && s.payload.cols === 95 && s.payload.rows === 28),
        'recovered post-replay fit reports settled 95x28 to backend',
    );
});

test('B2: SFTP _predictiveTermResize skips resizing a terminal while _ztermReplayPending is true', async () => {
    const sftpVm = await loadSftpVm();
    const main = sftpVm.ctx.document.getElementById('main-area');
    main._cw = 1076;
    main.style.getPropertyValue = () => '';

    const resized = [];
    const term = {
        cols: 130, rows: 35,
        _ztermReplayPending: true,
        element: {
            querySelector: (sel) => (sel === 'canvas'
                ? { getBoundingClientRect: () => ({ left: 0, top: 0, width: term.cols * 8, height: 100 }) }
                : null),
        },
        resize(c, r) { resized.push([c, r]); term.cols = c; term.rows = r; },
    };
    sftpVm.ctx.TabManager.tabs[0].term = term;

    sftpVm.SFTP._setDockVisible(true);
    assert.deepEqual(resized, [], 'SFTP dock open must not resize terminal mid-replay');
    assert.equal(term.cols, 130);

    // Once replay completes, predictive resize works normally again
    term._ztermReplayPending = false;
    sftpVm.SFTP._setDockVisible(false);
    assert.equal(resized.length, 1, 'predictive resize resumes after _ztermReplayPending clears');
});

// ── 10. Polish checks: CSI H / 2J inference & skipping redundant open scan ───

test('polish: inferReplayCols records line width on CSI H/f and clears lineMaxCol on CSI 2J/3J; wireTerminal skips redundant proposeDimensions when saved dims exist', async t => {
    // Line written to col 125 then jumped via CSI H (without CRLF) must record 125
    assert.equal(inferReplayCols('A'.repeat(125) + '\x1b[1;1HB'), 125);
    // CSI 2J clears the pending lineMaxCol so a subsequent CSI H does not falsely record pre-clear width
    assert.equal(inferReplayCols('A'.repeat(125) + '\x1b[2J\x1b[1;1HB'), 0);

    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    t.after(() => h.disposeAll());
    let proposeCalls = 0;
    const OrigFit = h.ctx.FitAddon;
    h.ctx.FitAddon = class extends OrigFit {
        proposeDimensions() {
            proposeCalls++;
            return super.proposeDimensions();
        }
    };
    await h.restoreLastTabs([{
        name: 'SavedBoth', type: 'local', command: 'bash.exe', args: [],
        content: buildYumInstallStream(130), contentCols: 130, contentRows: 35,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_saved');
    // Neither _referenceViewportSize nor the post-open fallback needs proposeDimensions when both saved dims are valid
    assert.equal(proposeCalls, 0, 'skips redundant post-open proposeDimensions when contentCols and contentRows are already valid');
    await settleWrites(tab.term);
});

// ── 11. Saved contentCols takes exact precedence over inferred redraw width ─

test('saved contentCols is used verbatim without widening by inferReplayCols (60-col wrapped shell command editing)', async t => {
    // Realistic 60-col bash/zsh session: a 115-col command wraps across 2 rows
    // at 60 cols; history recall + Ctrl-U uses CSI A + CR + CSI J calibrated to
    // 60-col wrapping, followed by normal command output (`seq 3`).
    const longCmd = 'user@host:~$ echo alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma';
    assert.ok(longCmd.length > 100);
    const raw =
        'user@host:~$ ls /usr\r\n'
        + 'bin  include  lib  local  sbin  share\r\n'
        + longCmd + '\r\n'
        + longCmd + '\x1b[1A\r\x1b[Juser@host:~$ seq 3\r\n'
        + '1\r\n2\r\n3\r\n'
        + 'user@host:~$ ';
    const replay = replayPayload(raw);
    const inferred = inferReplayCols(replay, wcwidth);
    assert.ok(inferred >= longCmd.length, `expected inferReplayCols >= ${longCmd.length}, got ${inferred}`);

    // Live 60-col reference
    const liveTerm = new BundledTerminal({ cols: 60, rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, raw);
    const liveLines = nonEmptyBufferLines(liveTerm).map(l => l.text);

    // Positive control: widening to max(60, inferred) breaks 60-col CSI A relative motion
    const widenedTerm = new BundledTerminal({ cols: inferred, rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(widenedTerm);
    t.after(() => widenedTerm.dispose());
    await writeAsync(widenedTerm, replay);
    widenedTerm.resize(60, 24);
    const widenedLines = nonEmptyBufferLines(widenedTerm).map(l => l.text);
    assert.notDeepEqual(
        widenedLines,
        liveLines,
        'widening a saved 60-col session to inferReplayCols shifts CSI A up into prior output',
    );

    // Fixed path: savedCols=60 is used verbatim, never widened by inferReplayCols
    const resolved = resolveReplayDimensions({
        savedCols: 60, savedRows: 24, viewportCols: 60, viewportRows: 24, replay, charWidth: wcwidth,
    });
    assert.equal(resolved.cols, 60);
    assert.equal(resolved.rows, 24);

    // End-to-end restore harness check at 60x24
    const h = createRestoreHarness({ viewportCols: 60, viewportRows: 24 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'Shell60', type: 'local', command: 'bash.exe', args: [],
        content: raw, contentCols: 60, contentRows: 24,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_60');
    assert.equal(tab.term.cols, 60, 'terminal initializes at exact saved 60 cols');
    await settleWrites(tab.term);
    h.ctx.__tq.advance(100);
    const restoredLines = nonEmptyBufferLines(tab.term).map(l => l.text);
    assert.deepEqual(
        restoredLines,
        liveLines,
        'restored 60-col wrapped shell editing matches live 60-col output row-for-row',
    );
});

// ── 12. Issue #104: symmetric ICH (@) and DCH (P) width inference ───────────

test('Issue #104: ICH right-shift replays verbatim with saved contentCols and inferReplayCols computes exact widened width (88) without widening legacy saves', async t => {
    const raw = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[20D' + '\x1b[1@X'.repeat(10) + '\r\n';
    const replay = replayPayload(raw);

    assert.equal(inferReplayCols(raw, wcwidth), 88);
    assert.equal(inferReplayCols(replay, wcwidth), 88);
    assert.deepEqual(
        resolveReplayDimensions({ replay, charWidth: wcwidth }),
        { cols: null, rows: null },
        'legacy save without savedCols or viewportCols does not widen via inferReplayCols',
    );
    assert.deepEqual(
        resolveReplayDimensions({ viewportCols: 80, viewportRows: 24, replay, charWidth: wcwidth }),
        { cols: 80, rows: 24 },
        'legacy save on 80-col viewport uses viewport width directly without inferReplayCols widening',
    );
    assert.deepEqual(
        resolveReplayDimensions({ savedCols: 120, savedRows: 24, viewportCols: 80, viewportRows: 24, replay, charWidth: wcwidth }),
        { cols: 120, rows: 24 },
        'stored contentCols takes precedence over narrower viewport',
    );

    // Live 120-col reference
    const liveTerm = new BundledTerminal({ cols: 120, rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, raw);
    const expectedLine = 'prompt$ echo ' + 'a'.repeat(45) + 'X'.repeat(10) + 'a'.repeat(20);
    const liveLines = nonEmptyBufferLines(liveTerm).map(l => l.text);
    assert.deepEqual(liveLines, [expectedLine]);

    // Pre-fix 80-col control: insertCells truncates the 8 rightmost chars off the edge
    const truncatedTerm = new BundledTerminal({ cols: 80, rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(truncatedTerm);
    t.after(() => truncatedTerm.dispose());
    await writeAsync(truncatedTerm, replay);
    assert.notDeepEqual(
        nonEmptyBufferLines(truncatedTerm).map(l => l.text),
        liveLines,
        'replaying at 80 cols truncates right-shifted trailing characters',
    );

    // Direct replay at inferReplayCols(replay, wcwidth) = 88 cols matches live verbatim
    const inferredCols = inferReplayCols(replay, wcwidth);
    const fixedTerm = new BundledTerminal({ cols: inferredCols, rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(fixedTerm);
    t.after(() => fixedTerm.dispose());
    await writeAsync(fixedTerm, replay);
    assert.deepEqual(
        nonEmptyBufferLines(fixedTerm).map(l => l.text),
        liveLines,
        'replaying at inferReplayCols (88 cols) reproduces the live ICH-shifted line verbatim',
    );

    // End-to-end restore harness: saved contentCols=120 on an 80-col viewport replays ICH verbatim then wraps cleanly
    const hSaved = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hSaved.disposeAll());
    await hSaved.restoreLastTabs([{
        name: 'SavedIch', type: 'local', command: 'bash.exe', args: [],
        content: raw, contentCols: 120, contentRows: 24,
    }]);
    const savedTab = hSaved.ctx.TabManager.tabs[0];
    hSaved.ctx.wireTerminal(savedTab, 'local_ich_saved');
    assert.equal(savedTab.term.cols, 120, 'wireTerminal starts ICH replay at stored 120 cols');
    await settleWrites(savedTab.term);
    assert.equal(savedTab.term.cols, 80, 'post-replay fit returns terminal to 80-col viewport');
    const wrapped = nonEmptyBufferLines(savedTab.term);
    assert.equal(wrapped.length, 2, '120-col restored line wraps cleanly onto 2 rows at 80 cols');
    assert.equal(wrapped[1].isWrapped, true);
    assert.equal(wrapped.map(l => l.text).join(''), expectedLine, 'zero trailing characters lost after 120 -> 80 fit');

    // End-to-end restore harness: legacy save lacking contentCols stays at live 80-col viewport
    const hLegacy = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hLegacy.disposeAll());
    await hLegacy.restoreLastTabs([{
        name: 'LegacyIch', type: 'local', command: 'bash.exe', args: [],
        content: raw,
    }]);
    const legacyTab = hLegacy.ctx.TabManager.tabs[0];
    hLegacy.ctx.wireTerminal(legacyTab, 'local_ich_legacy');
    assert.equal(legacyTab.term.cols, 80, 'legacy save without contentCols stays at viewport 80 cols (no inference widening)');
    await settleWrites(legacyTab.term);
    assert.equal(legacyTab.term.cols, 80);
});

test('Issue #104: inferReplayCols handles symmetric DCH+ICH, trailing/empty ICH, huge ICH clamp, and CJK ICH width', async t => {
    // Symmetric DCH + ICH (78 - 10 + 10) stays 78 with zero false width inflation
    const midLineSym = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[20D'
        + '\b\x1b[1P'.repeat(10) + '\x1b[1@X'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(midLineSym, wcwidth), 78, 'mid-line BS+DCH followed by ICH stays 78');

    const forwardSym = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[20D'
        + '\x1b[1P'.repeat(10) + '\x1b[1@X'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(forwardSym, wcwidth), 78, 'mid-line forward DCH followed by ICH stays 78');

    const eolSym = 'prompt$ echo ' + 'a'.repeat(65)
        + '\b\x1b[1P'.repeat(10) + '\x1b[1@X'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(eolSym, wcwidth), 78, 'EOL BS+DCH followed by ICH stays 78');

    // Trailing ICH at EOL and ICH on an empty line do not trigger width inference
    assert.equal(inferReplayCols('a'.repeat(100) + '\x1b[10@\r\n', wcwidth), 0, 'trailing ICH at EOL returns 0');
    assert.equal(inferReplayCols('\x1b[10@hello\r\n', wcwidth), 0, 'empty-line ICH returns 0');

    // Omitted, zero, and multi-param ICH follow xterm.js (params[0] || 1)
    assert.equal(inferReplayCols('a'.repeat(80) + '\x1b[10D\x1b[@X\x1b[0@Y\r\n', wcwidth), 82);
    assert.equal(inferReplayCols('a'.repeat(80) + '\x1b[10D\x1b[2;5@XY\r\n', wcwidth), 82);
    assert.equal(inferReplayCols('a'.repeat(80) + '\x1b[10D\x1b[;5@X\r\n', wcwidth), 81);

    // Huge ICH parameter clamps safely to MAX_REPLAY_COLS
    assert.equal(
        inferReplayCols('a'.repeat(40) + '\x1b[10D\x1b[999999@X\r\n', wcwidth),
        MAX_REPLAY_COLS,
        'huge ICH count clamps to MAX_REPLAY_COLS',
    );
    assert.equal(
        inferReplayCols('a'.repeat(40) + '\x1b[10D\x1b[2147483647@X\r\n', wcwidth),
        MAX_REPLAY_COLS,
        'INT32_MAX ICH count clamps to MAX_REPLAY_COLS',
    );

    // CJK insertion via CSI 2@ infers exact display-column width (76 + 4*2 = 84)
    const cjkRaw = 'prompt$ ' + 'a'.repeat(68) + '\x1b[10D' + '\x1b[2@中'.repeat(4) + '\r\n';
    assert.equal(inferReplayCols(cjkRaw, wcwidth), 84, 'CJK CSI 2@ infers display-column width 84');

    const liveTerm = new BundledTerminal({ cols: 120, rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, cjkRaw);

    const cjkTerm = new BundledTerminal({ cols: inferReplayCols(cjkRaw, wcwidth), rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(cjkTerm);
    t.after(() => cjkTerm.dispose());
    await writeAsync(cjkTerm, replayPayload(cjkRaw));
    assert.deepEqual(
        nonEmptyBufferLines(cjkTerm).map(l => l.text),
        nonEmptyBufferLines(liveTerm).map(l => l.text),
        'CJK ICH line replayed at inferred 84 display cols matches live verbatim',
    );
});

test('Issue #104: inferReplayCols shrinks lineMaxCol on EL/ED0/ECH and preserves it across bare CR for ICH', async t => {
    // EL 0 (CSI K / CSI ;2K) and ED 0 (CSI J / CSI ;2J) erase trailing cells so
    // subsequent ICH does not falsely inflate on top of erased ghost width
    const el0Ich = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[65Dhi\x1b[K\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(el0Ich, wcwidth), 78, 'CSI K shrinks lineMaxCol to col before ICH');
    assert.equal(
        inferReplayCols('prompt$ echo ' + 'a'.repeat(65) + '\x1b[65Dhi\x1b[;2K\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n', wcwidth),
        78,
        'CSI ;2K defaults first mode param to 0 (EL 0)',
    );
    assert.equal(
        inferReplayCols('\x1b[32m' + 'x'.repeat(150) + '\x1b[K\r\n', wcwidth),
        0,
        'trailing CSI K at EOL on a plain line does not trigger width inference',
    );

    const ed0Ich = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[65Dhi\x1b[J\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(ed0Ich, wcwidth), 78, 'CSI J (ED 0) shrinks lineMaxCol to col before ICH');
    assert.equal(
        inferReplayCols('prompt$ echo ' + 'a'.repeat(65) + '\x1b[65Dhi\x1b[;2J\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n', wcwidth),
        78,
        'CSI ;2J defaults first mode param to 0 (ED 0)',
    );

    // Repeated CSI 2K + CSI 1G + ICH must not ratchet lineMaxCol upward
    const repeatEl2 = 'a'.repeat(50) + ('\x1b[2K\x1b[1Gxy\b' + '\x1b[1@z'.repeat(20)).repeat(5) + '\r\n';
    assert.equal(inferReplayCols(repeatEl2, wcwidth), 50, 'CSI 2K resets lineMaxCol so repeated ICH never ratchets');

    // CSI 1K (EL 1) clears lineMaxCol only when [0, col + 1) covers the whole line
    assert.equal(
        inferReplayCols('a'.repeat(50) + '\b\x1b[1K\x1b[5D' + '\x1b[1@x'.repeat(5) + '\r\n', wcwidth),
        50,
        'CSI 1K covering lineMaxCol clears lineMaxCol so later ICH does not inflate',
    );
    assert.equal(
        inferReplayCols('a'.repeat(50) + '\x1b[10D\x1b[1K' + '\x1b[1@x'.repeat(5) + '\r\n', wcwidth),
        55,
        'CSI 1K leaving trailing cells beyond col+1 still tracks ICH right-shift',
    );

    // ECH (CSI X): full-tail erase shrinks lineMaxCol; partial mid-line erase keeps trailing peak
    const echFull = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[65Dhi\x1b[63X\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(echFull, wcwidth), 78, 'ECH covering through lineMaxCol prevents ghost ICH inflation');
    const echPartial = 'prompt$ echo ' + 'a'.repeat(65) + '\x1b[20D\x1b[5X' + '\x1b[1@x'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(echPartial, wcwidth), 88, 'partial ECH preserving trailing cells still infers ICH shift');

    // Bare CR does not erase cells: CR + CUF / prompt reprint + ICH infers 88 and replays verbatim
    const crCuf = 'prompt$ echo ' + 'a'.repeat(65) + '\r\x1b[13C' + '\x1b[1@X'.repeat(10) + '\r\n';
    const crReprint = 'prompt$ echo ' + 'a'.repeat(65) + '\rprompt$ echo ' + '\x1b[1@X'.repeat(10) + '\r\n';
    const expectedLine = 'prompt$ echo ' + 'X'.repeat(10) + 'a'.repeat(65);
    for (const [label, raw] of [['CR + CUF + ICH', crCuf], ['CR + prompt reprint + ICH', crReprint]]) {
        assert.equal(inferReplayCols(raw, wcwidth), 88, `${label}: infers 88 cols`);

        const liveTerm = new BundledTerminal({ cols: 120, rows: 24, scrollback: 100, allowProposedApi: true });
        installOn(liveTerm);
        t.after(() => liveTerm.dispose());
        await writeAsync(liveTerm, raw);
        const liveLines = nonEmptyBufferLines(liveTerm).map(l => l.text);
        assert.deepEqual(liveLines, [expectedLine], `${label}: live reference matches expected 88-col line`);

        const replayedTerm = new BundledTerminal({ cols: inferReplayCols(raw, wcwidth), rows: 24, scrollback: 100, allowProposedApi: true });
        installOn(replayedTerm);
        t.after(() => replayedTerm.dispose());
        await writeAsync(replayedTerm, replayPayload(raw));
        assert.deepEqual(
            nonEmptyBufferLines(replayedTerm).map(l => l.text),
            liveLines,
            `${label}: replay at inferred 88 cols matches live verbatim`,
        );
    }

    // Combined bare CR + shorter overwrite + CSI K + ICH stays exact (no inflation)
    const crEraseIch = 'prompt$ echo ' + 'a'.repeat(65) + '\rprompt$ hi\x1b[K\x1b[2D' + '\x1b[1@x'.repeat(10) + '\r\n';
    assert.equal(inferReplayCols(crEraseIch, wcwidth), 78, 'bare CR + shorter overwrite + CSI K + ICH stays 78');
});
