// Regression tests for GitHub Issue #82: switching from a tab without SFTP open
// to a tab with SFTP open (and vice versa / SFTP-to-SFTP / split tabs) must not
// transiently resize or re-wrap the incoming terminal and snap back ~0.5s later.
//
// Driven through the REAL renderer scripts (sftp-path.js, transfer-manager.js,
// sftp.js, tabs.js, terminal.js, split-layout.js, pane-fields.js, ipc.js) and
// the REAL vendored xterm.js +
// FitAddon bundle for buffer line-wrap and scroll-sync verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { loadSftpVm } from './helpers/sftp-vm.mjs';
import { installHostBridge } from './helpers/host-bridge-vm.mjs';

const src = (f) => readFileSync(new URL(`../src/renderer/${f}`, import.meta.url), 'utf8');
const vendor = (f) => readFileSync(new URL(`../src/vendor/${f}`, import.meta.url), 'utf8');
const XTERM_BUNDLE = vendor('xterm.js');
const FIT_BUNDLE = vendor('addon-fit.js');

// Compute dock reserve matching app.css:
//   min(var(--sftp-width, 320px), calc(100% - 240px)) + 12px
function dockReserve(main) {
    const mainW = main._cw || 0;
    const cssW = parseFloat(main.style.getPropertyValue('--sftp-width')) || 320;
    return Math.max(0, Math.min(cssW, mainW - 240) + 12);
}

// Stage dynamic CSS-like geometry on #main-area so .term-wrap, .term-inner,
// .split-root, .split-pane, and .pane-body reflect #main-area.sftp-open and
// --sftp-width live, mirroring app.css.
function stageDynamicMain(vmEnv, width = 1076, height = 600) {
    const main = vmEnv.ctx.document.getElementById('main-area');
    main._cw = width;
    main._ch = height;
    const cssVars = new Map();
    main.style = {
        setProperty(k, v) { cssVars.set(k, String(v)); },
        getPropertyValue(k) { return cssVars.get(k) || ''; },
    };
    return {
        main,
        setWidth(w) { main._cw = w; },
        setSftpWidth(px) { main.style.setProperty('--sftp-width', `${px}px`); },
    };
}

// Create a single-terminal SSH or local tab whose wrap/inner widths dynamically
// track main.classList.contains('sftp-open') and whose FitAddon mirrors the
// real FitAddon.proposeDimensions() math (scrollBarW = 14, wrap padding = 32).
function mountDynamicTab(vmEnv, main, { id, tabId, type = 'ssh', cellW = 8, rows = 40, connected = true }) {
    const ctx = vmEnv.ctx;
    const wrap = ctx.document.createElement('div');
    wrap.id = 'wrap_' + id;
    wrap.className = 'term-wrap';
    const inner = ctx.document.createElement('div');
    inner.className = 'term-inner';
    wrap.appendChild(inner);
    main.appendChild(wrap);

    const wrapWidth = () => {
        if (!wrap.classList.contains('active')) return 0;
        const mainW = main._cw || 0;
        return main.classList.contains('sftp-open') ? Math.max(0, mainW - dockReserve(main)) : mainW;
    };
    const innerWidth = () => Math.max(0, wrapWidth() - 32);
    const boxHeight = () => (wrap.classList.contains('active') ? (main._ch || 600) : 0);

    Object.defineProperty(wrap, 'clientWidth', { get: wrapWidth, configurable: true });
    Object.defineProperty(wrap, 'clientHeight', { get: boxHeight, configurable: true });
    Object.defineProperty(inner, 'clientWidth', { get: innerWidth, configurable: true });
    Object.defineProperty(inner, 'clientHeight', { get: boxHeight, configurable: true });

    const resizeLog = [];
    const fitLog = [];
    const showSnapshots = [];
    const origAdd = wrap.classList.add.bind(wrap.classList);
    wrap.classList.add = (...cs) => {
        if (cs.includes('active')) {
            showSnapshots.push({
                sftpOpenOnShow: main.classList.contains('sftp-open'),
                sftpAnimatingOnShow: main.classList.contains('sftp-animating'),
                dockOpenOnShow: vmEnv.SFTP.isOpen,
                globalSftpAnimating: ctx._sftpAnimating,
            });
        }
        return origAdd(...cs);
    };

    const proposeCols = () => {
        const w = innerWidth();
        if (!(w > 0)) return null;
        return Math.max(2, Math.floor(Math.max(0, Math.floor(w) - 14) / cellW));
    };

    const term = {
        cols: 80,
        rows,
        options: { scrollback: 1000 },
        _core: {
            _renderService: {
                dimensions: { css: { cell: { width: cellW, height: 16 } } },
            },
        },
        element: null,
        loadAddon() {},
        focus() {},
        scrollToBottom() {},
        resize(c, r) {
            resizeLog.push({ cols: c, rows: r, sftpOpen: main.classList.contains('sftp-open') });
            term.cols = c;
            term.rows = r;
        },
    };
    const canvas = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: term.cols * cellW, height: rows * 16 }),
    };
    const termEl = ctx.document.createElement('div');
    termEl.className = 'xterm';
    const origQS = termEl.querySelector.bind(termEl);
    termEl.querySelector = (sel) => (sel === 'canvas' ? canvas : origQS(sel));
    inner.appendChild(termEl);
    term.element = termEl;

    const fitAddon = {
        fit() {
            const cols = proposeCols();
            fitLog.push({ proposed: cols, before: term.cols, sftpOpen: main.classList.contains('sftp-open') });
            if (cols != null && cols !== term.cols) term.resize(cols, term.rows);
        },
    };

    const tab = { id, tabId, name: id, type, connected, term, fitAddon };
    ctx.TabManager.tabs.push(tab);
    return { tab, wrap, inner, term, fitAddon, resizeLog, fitLog, showSnapshots, proposeCols };
}

function mountDynamicSplitTab(vmEnv, main, { id, panesSpec, cellW = 8, rows = 40 }) {
    const ctx = vmEnv.ctx;
    const rootEl = ctx.document.createElement('div');
    rootEl.id = 'split_' + id;
    rootEl.className = 'split-root';
    rootEl.style.display = 'none';
    main.appendChild(rootEl);

    const rootWidth = () => {
        if (rootEl.style.display === 'none') return 0;
        const mainW = main._cw || 0;
        return main.classList.contains('sftp-open') ? Math.max(0, mainW - dockReserve(main)) : mainW;
    };
    const rootHeight = () => (rootEl.style.display === 'none' ? 0 : (main._ch || 600));
    Object.defineProperty(rootEl, 'clientWidth', { get: rootWidth, configurable: true });
    Object.defineProperty(rootEl, 'clientHeight', { get: rootHeight, configurable: true });

    const panes = [];
    const paneRecords = new Map();
    const ratios = panesSpec.map((p) => p.ratio);

    for (const spec of panesSpec) {
        const paneEl = ctx.document.createElement('div');
        paneEl.className = 'split-pane';
        paneEl.setAttribute('data-pane', spec.id);
        paneEl.style.width = `${spec.ratio * 100}%`;
        const bodyEl = ctx.document.createElement('div');
        bodyEl.className = 'pane-body';
        bodyEl.id = 'pane-body_' + spec.id;
        paneEl.appendChild(bodyEl);
        rootEl.appendChild(paneEl);

        const paneWidth = () => {
            if (rootEl.style.display === 'none' || paneEl.style.display === 'none') return 0;
            const pct = parseFloat(paneEl.style.width) || (spec.ratio * 100);
            return rootWidth() * (pct / 100);
        };
        const bodyWidth = () => Math.max(0, paneWidth() - 32);
        Object.defineProperty(paneEl, 'clientWidth', { get: paneWidth, configurable: true });
        Object.defineProperty(paneEl, 'clientHeight', { get: rootHeight, configurable: true });
        Object.defineProperty(bodyEl, 'clientWidth', { get: bodyWidth, configurable: true });
        Object.defineProperty(bodyEl, 'clientHeight', { get: rootHeight, configurable: true });

        const resizeLog = [];
        const term = {
            cols: 60,
            rows,
            options: { scrollback: 1000 },
            _core: {
                _renderService: {
                    dimensions: { css: { cell: { width: cellW, height: 16 } } },
                },
            },
            element: null,
            loadAddon() {},
            focus() {},
            scrollToBottom() {},
            resize(c, r) {
                resizeLog.push({ cols: c, rows: r, sftpOpen: main.classList.contains('sftp-open') });
                term.cols = c;
                term.rows = r;
            },
        };
        const canvas = {
            getBoundingClientRect: () => ({ left: 0, top: 0, width: term.cols * cellW, height: rows * 16 }),
        };
        const termEl = ctx.document.createElement('div');
        termEl.className = 'xterm';
        const origQS = termEl.querySelector.bind(termEl);
        termEl.querySelector = (sel) => (sel === 'canvas' ? canvas : origQS(sel));
        bodyEl.appendChild(termEl);
        term.element = termEl;

        const fitAddon = {
            fit() {
                const w = bodyWidth();
                if (!(w > 0)) return;
                const cols = Math.max(2, Math.floor(Math.max(0, Math.floor(w) - 14) / cellW));
                if (cols !== term.cols) term.resize(cols, term.rows);
            },
        };

        const pane = {
            id: spec.id,
            name: spec.id,
            type: spec.type || 'ssh',
            tabId: spec.tabId,
            connected: spec.connected !== false,
            focused: !!spec.focused,
            term,
            fitAddon,
        };
        panes.push(pane);
        paneRecords.set(spec.id, { pane, paneEl, bodyEl, term, fitAddon, resizeLog });
    }

    const tab = {
        id,
        name: id,
        type: 'ssh',
        tabId: null,
        connected: true,
        splitRoot: { orientation: 'h', children: panes, ratios },
    };
    ctx.TabManager.tabs.push(tab);
    return { tab, rootEl, panes, paneRecords };
}

async function openAndSettleSftp(vmEnv, backendId, path = '/home/user') {
    const p = vmEnv.SFTP.open(backendId);
    await vmEnv.drain();
    const openCall = vmEnv.pending('sftp-open', (k) => k.args.tabId === backendId)[0];
    if (openCall) vmEnv.settle(openCall, { path, files: [] });
    const readdirCall = vmEnv.pending('sftp-readdir', (k) => k.args.tabId === backendId)[0];
    if (readdirCall) vmEnv.settle(readdirCall, { files: [] });
    await vmEnv.drain();
    await p;
}

// ── 1. Core Issue #82: no-SFTP tab -> SFTP-open tab never shrinks/rewraps ───

test('issue #82: switching from a non-SFTP tab to an SFTP-open tab keeps exact SFTP width from frame 0 through 1000ms', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const a = mountDynamicTab(vmEnv, main, { id: 'tabNoSftp', tabId: 'sessNoSftp', type: 'ssh' });
    const b = mountDynamicTab(vmEnv, main, { id: 'tabWithSftp', tabId: 'sessWithSftp', type: 'ssh' });

    // Activate tab A (no SFTP) and settle at full width: floor((1076-32-14)/8) = 128 cols.
    ctx.TabManager.switchTo('tabNoSftp');
    ctx.__tq.advance(50);
    assert.equal(a.term.cols, 128, 'staging: tab A settled at full width');

    // Activate tab B, open SFTP, and let the manual open animation + settle finish.
    ctx.TabManager.switchTo('tabWithSftp');
    ctx.__tq.advance(50);
    assert.equal(b.term.cols, 128, 'staging: tab B starts at full width before opening SFTP');

    await openAndSettleSftp(vmEnv, 'sessWithSftp', '/srv/app');
    ctx.__tq.advance(600); // finish 220ms animation + 320ms settle
    assert.equal(b.term.cols, 87, 'staging: tab B settled at exact SFTP-open width (87 cols)');
    assert.equal(ctx._sftpAnimating, false);

    // Switch away to tab A (no SFTP).
    ctx.TabManager.switchTo('tabNoSftp');
    ctx.__tq.advance(600);
    assert.equal(a.term.cols, 128, 'tab A remains at exact full width');
    assert.equal(main.classList.contains('sftp-open'), false);

    // Clear logs and perform the exact Issue #82 switch: non-SFTP (A) -> SFTP-open (B).
    b.resizeLog.length = 0;
    b.showSnapshots.length = 0;
    ctx.TabManager.switchTo('tabWithSftp');

    // Dock must already be open BEFORE wrap_tabWithSftp receives .active.
    assert.equal(b.showSnapshots.length, 1);
    assert.deepEqual(b.showSnapshots[0], {
        sftpOpenOnShow: true,
        sftpAnimatingOnShow: false,
        dockOpenOnShow: true,
        globalSftpAnimating: false,
    }, 'sftp-open lands before the incoming wrap becomes visible, with no transition animation');

    // Check every instant across the old ~0.5s flicker window (0, 10, 100, 220, 540, 1000ms).
    assert.equal(b.term.cols, 87, 't=0ms: must not double-shrink below 87 cols');
    for (const step of [10, 90, 120, 320, 460]) {
        ctx.__tq.advance(step);
        assert.equal(b.term.cols, 87, `cols must stay 87 after +${step}ms`);
    }
    assert.deepEqual(b.resizeLog, [], 'zero transient term.resize calls across the switch and settle window');
    assert.equal(ctx._sftpAnimating, false, '_sftpAnimating stays false');
    assert.equal(main.classList.contains('sftp-animating'), false, 'no sftp-animating transition class');
    assert.equal(vmEnv.SFTP._dockAnimTimer, null, 'no dock animation timer scheduled');
});

// ── 2. Reverse direction: SFTP-open tab -> non-SFTP tab ─────────────────────

test('issue #82 reverse: switching from an SFTP-open tab to a non-SFTP tab never transiently widens past full width', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const a = mountDynamicTab(vmEnv, main, { id: 'tabNoSftp', tabId: 'sessNoSftp', type: 'local' });
    const b = mountDynamicTab(vmEnv, main, { id: 'tabWithSftp', tabId: 'sessWithSftp', type: 'ssh' });

    ctx.TabManager.switchTo('tabNoSftp');
    ctx.__tq.advance(50);
    assert.equal(a.term.cols, 128);

    ctx.TabManager.switchTo('tabWithSftp');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessWithSftp');
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 87);

    a.resizeLog.length = 0;
    a.showSnapshots.length = 0;
    ctx.TabManager.switchTo('tabNoSftp');

    assert.equal(a.showSnapshots.length, 1);
    assert.deepEqual(a.showSnapshots[0], {
        sftpOpenOnShow: false,
        sftpAnimatingOnShow: false,
        dockOpenOnShow: false,
        globalSftpAnimating: false,
    }, 'sftp-open is cleared before the non-SFTP wrap becomes visible');

    for (const step of [0, 10, 220, 320, 450]) {
        if (step > 0) ctx.__tq.advance(step);
        assert.equal(a.term.cols, 128, `tab A must stay 128 cols (never transiently widen to 170) at +${step}ms`);
    }
    assert.deepEqual(a.resizeLog, [], 'zero transient resize on tab A');
    assert.equal(ctx._sftpAnimating, false);
});

// ── 3. SFTP-open -> SFTP-open (steady state and mid-animation) ──────────────

test('switching between two SFTP-open tabs keeps exact SFTP width even mid-animation', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });
    const c = mountDynamicTab(vmEnv, main, { id: 'tabC', tabId: 'sessC', type: 'ssh' });

    // Open SFTP on both B and C so both are settled at 87 cols.
    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessB', '/home/b');
    ctx.__tq.advance(600);

    ctx.TabManager.switchTo('tabC');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessC', '/home/c');
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 87);
    assert.equal(c.term.cols, 87);

    // Steady-state switch C -> B.
    b.resizeLog.length = 0;
    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 87);
    assert.deepEqual(b.resizeLog, []);
    assert.equal(vmEnv.SFTP.isOpen, true);
    assert.equal(vmEnv.SFTP._tabId, 'sessB');

    // Now close SFTP on B, reopen SFTP on B (starts 220ms animation), and switch
    // to C mid-animation at t=50ms: C must NOT double-shrink and animation must end.
    vmEnv.SFTP.close();
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 128);

    void vmEnv.SFTP.open('sessB');
    assert.equal(ctx._sftpAnimating, true, 'staging: manual open animation in progress');
    assert.equal(b.term.cols, 87, 'staging: B predicted to 87');

    ctx.__tq.advance(50);
    c.resizeLog.length = 0;
    ctx.TabManager.switchTo('tabC');
    assert.equal(ctx._sftpAnimating, false, 'mid-animation switch cancels stale animation flag');
    assert.equal(main.classList.contains('sftp-animating'), false);
    assert.equal(vmEnv.SFTP._dockAnimTimer, null);
    ctx.__tq.advance(600);
    assert.equal(c.term.cols, 87, 'C stays at 87 cols (never double-shrunk)');
    assert.deepEqual(c.resizeLog, []);
});

// ── 4. Mid-close-animation switch to non-SFTP tab clears lingering animation ─

test('switching to a non-SFTP tab mid-close-animation cancels the stale timer and does not block fit', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const a = mountDynamicTab(vmEnv, main, { id: 'tabA', tabId: 'sessA', type: 'local' });
    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });

    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessB');
    ctx.__tq.advance(600);

    // Start manual close animation on B (220ms), then switch to A at t=40ms.
    vmEnv.SFTP.close();
    assert.equal(ctx._sftpAnimating, true);
    assert.ok(vmEnv.SFTP._dockAnimTimer != null);
    ctx.__tq.advance(40);

    a.fitLog.length = 0;
    ctx.TabManager.switchTo('tabA');
    assert.equal(ctx._sftpAnimating, false, 'stale close animation cancelled on tab switch');
    assert.equal(vmEnv.SFTP._dockAnimTimer, null);
    assert.equal(main.classList.contains('sftp-animating'), false);

    ctx.__tq.advance(10);
    assert.equal(a.fitLog.length, 1, 'incoming tab 10ms fit runs instead of being blocked by dead animation');
    assert.equal(a.term.cols, 128);
});

// ── 5. Split tabs: SFTP-open split <-> non-SFTP + within-split pane focus ────

test('split tab with SFTP open switches cleanly from non-SFTP tab with exact _gapXPct and zero double-shrink', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const a = mountDynamicTab(vmEnv, main, { id: 'tabNoSftp', tabId: 'sessNoSftp', type: 'local' });
    const s = mountDynamicSplitTab(vmEnv, main, {
        id: 'tabSplit',
        panesSpec: [
            { id: 'p_1', type: 'ssh', tabId: 'sess1', ratio: 0.6, focused: true },
            { id: 'p_2', type: 'ssh', tabId: 'sess2', ratio: 0.4, focused: false },
        ],
    });

    ctx.TabManager.switchTo('tabSplit');
    ctx.__tq.advance(350);
    await openAndSettleSftp(vmEnv, 'sess1', '/srv/split');
    ctx.__tq.advance(600);

    // Re-layout under SFTP-open width and settle exact cols for both panes.
    ctx.TabManager._layoutSplit(s.tab);
    ctx.__tq.advance(400);
    const p1SftpCols = s.paneRecords.get('p_1').term.cols;
    const p2SftpCols = s.paneRecords.get('p_2').term.cols;
    const expectedGapPct = (8 / (1076 - 332)) * 100;
    assert.ok(Math.abs(s.tab._gapXPct - expectedGapPct) < 1e-6, 'staging: split gap computed for SFTP-open width');

    // Switch away to non-SFTP tab A, then back to split tab S.
    ctx.TabManager.switchTo('tabNoSftp');
    ctx.__tq.advance(50);
    assert.equal(a.term.cols, 128);

    s.paneRecords.get('p_1').resizeLog.length = 0;
    s.paneRecords.get('p_2').resizeLog.length = 0;
    ctx.TabManager.switchTo('tabSplit');

    assert.equal(main.classList.contains('sftp-open'), true, 'sftp-open set before _layoutSplit');
    assert.ok(Math.abs(s.tab._gapXPct - expectedGapPct) < 1e-6, '_layoutSplit measured SFTP-open root width (744px), not 1076px');
    assert.equal(s.paneRecords.get('p_1').term.cols, p1SftpCols);
    assert.equal(s.paneRecords.get('p_2').term.cols, p2SftpCols);

    ctx.__tq.advance(1000);
    assert.equal(s.paneRecords.get('p_1').term.cols, p1SftpCols);
    assert.equal(s.paneRecords.get('p_2').term.cols, p2SftpCols);
    assert.deepEqual(s.paneRecords.get('p_1').resizeLog, [], 'pane 1 never transiently resized');
    assert.deepEqual(s.paneRecords.get('p_2').resizeLog, [], 'pane 2 never transiently resized');

    // Within-split SSH->SSH focus switch mid-animation must never double-shrink.
    vmEnv.SFTP.close();
    ctx.__tq.advance(600);
    void vmEnv.SFTP.open('sess1');
    const p1AfterOpen = s.paneRecords.get('p_1').term.cols;
    const p2AfterOpen = s.paneRecords.get('p_2').term.cols;
    assert.equal(ctx._sftpAnimating, true);

    ctx.TabManager._focusPane(s.tab, 'p_2'); // rebinds to sess2 while open animation is still running
    assert.equal(vmEnv.SFTP._tabId, 'sess2', '_focusPane rebound SFTP dock to pane 2');
    assert.equal(s.paneRecords.get('p_1').term.cols, p1AfterOpen, 'pane 1 not double-shrunk on mid-anim SSH->SSH rebind');
    assert.equal(s.paneRecords.get('p_2').term.cols, p2AfterOpen, 'pane 2 not double-shrunk on mid-anim SSH->SSH rebind');
    ctx.__tq.advance(600);
    assert.equal(ctx._sftpAnimating, false);
});

// ── 6. Window resize & SFTP width drag while hidden -> immediate 10ms fit ────

test('window resize and SFTP dock width change while hidden refit cleanly at 10ms without double-shrinking', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main, setWidth, setSftpWidth } = stageDynamicMain(vmEnv, 1076, 600);

    mountDynamicTab(vmEnv, main, { id: 'tabA', tabId: 'sessA', type: 'local' });
    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });

    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessB');
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 87);

    // Switch to tab A and widen the window + adjust --sftp-width while B is hidden.
    ctx.TabManager.switchTo('tabA');
    ctx.__tq.advance(50);
    setWidth(1400);
    setSftpWidth(400); // dock reserve = 412 -> target wrap = 988 -> inner = 956 -> floor((956-14)/8) = 117

    b.resizeLog.length = 0;
    ctx.TabManager.switchTo('tabB');
    assert.equal(b.resizeLog.length, 0, 'no wrong-direction predictive shrink at t=0');
    ctx.__tq.advance(10);
    assert.equal(b.term.cols, 117, 'fits directly to the new SFTP-open width at 10ms (not 540ms)');
    assert.deepEqual(b.resizeLog.map((r) => r.cols), [117], 'exactly one resize directly to the final width');

    ctx.__tq.advance(1000);
    assert.equal(b.term.cols, 117);
    assert.equal(b.resizeLog.length, 1);
});

// ── 7. Manual open/close with animations ON vs OFF (in-app animations setting) ─

test('manual SFTP open/close keeps animated transition when enabled and snaps cleanly when animations=false', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });
    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    assert.equal(b.term.cols, 128);

    // Animations enabled (default): manual open animates and predicts exact 87 cols up front.
    b.resizeLog.length = 0;
    await openAndSettleSftp(vmEnv, 'sessB');
    assert.equal(main.classList.contains('sftp-animating'), true, 'manual open animates');
    assert.equal(ctx._sftpAnimating, true);
    assert.equal(b.term.cols, 87, 'exact target cols predicted at animation start');
    ctx.__tq.advance(600);
    assert.equal(ctx._sftpAnimating, false);
    assert.equal(main.classList.contains('sftp-animating'), false);
    assert.deepEqual(b.resizeLog.map((r) => r.cols), [87], 'settle confirms 87 with zero second resize');

    // Manual close animates back to exact 128 cols up front.
    b.resizeLog.length = 0;
    vmEnv.SFTP.close();
    assert.equal(main.classList.contains('sftp-animating'), true);
    assert.equal(ctx._sftpAnimating, true);
    assert.equal(b.term.cols, 128);
    ctx.__tq.advance(600);
    assert.equal(ctx._sftpAnimating, false);
    assert.deepEqual(b.resizeLog.map((r) => r.cols), [128]);

    // Animations disabled (_settingsConfig.animations === false): manual open/close
    // snap synchronously with no sftp-animating class or _sftpAnimating stall.
    ctx._settingsConfig.animations = false;
    b.resizeLog.length = 0;
    await openAndSettleSftp(vmEnv, 'sessB');
    assert.equal(main.classList.contains('sftp-open'), true);
    assert.equal(main.classList.contains('sftp-animating'), false, 'no transition class when animations=false');
    assert.equal(ctx._sftpAnimating, false, '_sftpAnimating stays false when animations=false');
    assert.equal(vmEnv.SFTP._dockAnimTimer, null);
    assert.equal(b.term.cols, 87, 'immediately fitted to 87 cols');

    vmEnv.SFTP.close();
    assert.equal(main.classList.contains('sftp-open'), false);
    assert.equal(main.classList.contains('sftp-animating'), false);
    assert.equal(ctx._sftpAnimating, false);
    assert.equal(b.term.cols, 128, 'immediately fitted back to 128 cols');
});

// ── 8. Defense-in-depth: _predictiveTermResize is idempotent & handles DOM/max

test('_predictiveTermResize is idempotent with container geometry, supports DOM renderer, and skips hidden maximized siblings', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });
    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    assert.equal(b.term.cols, 128);

    // Calling _predictiveTermResize(main, true) twice never double-shrinks.
    b.resizeLog.length = 0;
    vmEnv.SFTP._predictiveTermResize(main, true);
    vmEnv.SFTP._predictiveTermResize(main, true);
    assert.equal(b.term.cols, 87);
    assert.deepEqual(b.resizeLog.map((r) => r.cols), [87], 'second open prediction is a no-op');

    // Calling _predictiveTermResize(main, false) twice never double-widens.
    b.resizeLog.length = 0;
    vmEnv.SFTP._predictiveTermResize(main, false);
    vmEnv.SFTP._predictiveTermResize(main, false);
    assert.equal(b.term.cols, 128);
    assert.deepEqual(b.resizeLog.map((r) => r.cols), [128], 'second close prediction is a no-op');

    // DOM-renderer fallback (no <canvas>, only _core._renderService.dimensions.css.cell.width).
    b.term.element.querySelector = () => null;
    b.resizeLog.length = 0;
    vmEnv.SFTP._predictiveTermResize(main, true);
    assert.equal(b.term.cols, 87, 'DOM-rendered terminal uses core cell width to compute exact target cols');

    // Split tab with a maximized pane: visible pane resizes to full target width, hidden sibling skipped.
    const s = mountDynamicSplitTab(vmEnv, main, {
        id: 'tabMax',
        panesSpec: [
            { id: 'p_vis', type: 'ssh', tabId: 'sessVis', ratio: 0.5, focused: true },
            { id: 'p_hid', type: 'ssh', tabId: 'sessHid', ratio: 0.5, focused: false },
        ],
    });
    s.tab._maximizedPaneId = 'p_vis';
    ctx.TabManager.switchTo('tabMax');
    ctx.__tq.advance(300);
    const visRec = s.paneRecords.get('p_vis');
    const hidRec = s.paneRecords.get('p_hid');
    visRec.paneEl.style.width = '100%';
    hidRec.paneEl.style.display = 'none';
    visRec.term.cols = 128;
    hidRec.term.cols = 60;
    visRec.resizeLog.length = 0;
    hidRec.resizeLog.length = 0;

    vmEnv.SFTP._predictiveTermResize(main, true);
    assert.equal(visRec.term.cols, 87, 'maximized pane takes full SFTP-open target width');
    assert.equal(hidRec.term.cols, 60, 'minimized sibling (0px) is skipped');
    assert.deepEqual(hidRec.resizeLog, []);
});

// ── 9. Edge & failure paths: active drag + switchTo, closeTab, throwing resize

test('edge paths never leave _sftpAnimating stuck or double-resize on closeTab', async () => {
    const vmEnv = await loadSftpVm();
    const ctx = vmEnv.ctx;
    ctx.TabManager.tabs.length = 0;
    ctx.TabManager.activeId = null;
    const { main } = stageDynamicMain(vmEnv, 1076, 600);

    const a = mountDynamicTab(vmEnv, main, { id: 'tabA', tabId: 'sessA', type: 'ssh' });
    const b = mountDynamicTab(vmEnv, main, { id: 'tabB', tabId: 'sessB', type: 'ssh' });

    ctx.TabManager.switchTo('tabA');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessA');
    ctx.__tq.advance(600);
    ctx.TabManager.switchTo('tabB');
    ctx.__tq.advance(50);
    await openAndSettleSftp(vmEnv, 'sessB');
    ctx.__tq.advance(600);
    assert.equal(a.term.cols, 87);
    assert.equal(b.term.cols, 87);

    // 9a: Active width drag (_sftpResizing) retains ownership of _sftpAnimating across switchTo,
    // then clears cleanly on pointercancel.
    const handle = ctx.document.getElementById('sftp-resize');
    handle.dispatch('pointerdown', { preventDefault() {}, pointerId: 1, clientX: 700 });
    assert.equal(ctx._sftpResizing, true);
    assert.equal(ctx._sftpAnimating, true);

    ctx.TabManager.switchTo('tabA');
    assert.equal(ctx._sftpAnimating, true, 'live width drag keeps _sftpAnimating until release');
    handle.dispatch('pointercancel', { pointerId: 1 });
    assert.equal(ctx._sftpResizing, false);
    assert.equal(ctx._sftpAnimating, false, 'pointercancel clears _sftpAnimating cleanly');

    // 9b: Closing active SFTP-open tab A when neighbor tab B also has SFTP open
    // does not resize dying tab A, does not resize neighbor B, and leaves _sftpAnimating false.
    a.resizeLog.length = 0;
    b.resizeLog.length = 0;
    ctx.TabManager.closeTab('tabA');
    assert.equal(ctx.TabManager.activeId, 'tabB');
    assert.equal(vmEnv.SFTP.isOpen, true, 'dock stays open for SFTP-open neighbor B');
    assert.equal(main.classList.contains('sftp-open'), true);
    assert.equal(ctx._sftpAnimating, false, '_sftpAnimating never stuck after closeTab');
    assert.deepEqual(a.resizeLog, [], 'dying tab A is not pointlessly resized');
    assert.deepEqual(b.resizeLog, [], 'neighbor tab B is not transiently resized');
    ctx.__tq.advance(600);
    assert.equal(b.term.cols, 87);
    assert.deepEqual(b.resizeLog, []);

    // 9c: Throwing term.resize during manual dock open never leaves _sftpAnimating stuck.
    vmEnv.SFTP.close();
    ctx.__tq.advance(600);
    const origResize = b.term.resize;
    b.term.resize = () => { throw new Error('disposed'); };
    assert.doesNotThrow(() => vmEnv.SFTP._setDockVisible(true));
    ctx.__tq.advance(220);
    assert.equal(ctx._sftpAnimating, false, 'animation timer clears _sftpAnimating even after resize throw');
    b.term.resize = origResize;
});

// ── 10. Real vendored xterm.js + FitAddon + sftp.js end-to-end line-wrap & scroll proof ─

function createRealXtermSftpEnv({ mainW = 1076, mainH = 600, cellW = 8, cellH = 16 } = {}) {
    function classSet(str) { return new Set(String(str || '').split(/\s+/).filter(Boolean)); }
    const docListeners = new Map();
    const winListeners = new Map();
    const pendingScrollEvents = new Set();
    const rafs = new Map();
    let nextRafId = 1;
    let nextTimerId = 1;
    let now = 0;
    const timers = new Map();
    let mainEl = null;

    function mkEl(tag = 'DIV') {
        const el = {
            nodeType: 1,
            tagName: String(tag).toUpperCase(),
            style: {},
            dataset: {},
            children: [],
            childNodes: [],
            _listeners: new Map(),
            parentElement: null,
            parentNode: null,
            className: '',
            id: '',
            innerHTML: '',
            textContent: '',
            value: '',
            _scrollTop: 0,
            _attrs: new Map(),
            get isConnected() {
                let cur = this;
                while (cur) { if (cur === body) return true; cur = cur.parentElement; }
                return false;
            },
            setAttribute(k, v) { if (k === 'id') this.id = v; this._attrs.set(k, String(v)); },
            getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; },
            removeAttribute(k) { this._attrs.delete(k); },
            appendChild(c) {
                if (c._fragment) { for (const ch of c.children.slice()) this.appendChild(ch); return c; }
                if (c.parentElement) c.remove();
                c.parentElement = this; c.parentNode = this;
                this.children.push(c); this.childNodes.push(c);
                return c;
            },
            insertBefore(c, ref) {
                if (c.parentElement) c.remove();
                c.parentElement = this; c.parentNode = this;
                const i = ref ? this.children.indexOf(ref) : -1;
                if (i >= 0) { this.children.splice(i, 0, c); this.childNodes.splice(i, 0, c); }
                else { this.children.push(c); this.childNodes.push(c); }
                return c;
            },
            removeChild(c) {
                const i = this.children.indexOf(c);
                if (i >= 0) this.children.splice(i, 1);
                const j = this.childNodes.indexOf(c);
                if (j >= 0) this.childNodes.splice(j, 1);
                c.parentElement = null; c.parentNode = null;
                return c;
            },
            replaceChildren(...nodes) {
                for (const ch of this.children.slice()) this.removeChild(ch);
                for (const n of nodes) {
                    if (n && typeof n === 'object') this.appendChild(n);
                }
            },
            remove() { if (this.parentElement) this.parentElement.removeChild(this); },
            addEventListener(type, fn) {
                if (!this._listeners.has(type)) this._listeners.set(type, []);
                this._listeners.get(type).push(fn);
            },
            removeEventListener(type, fn) {
                const l = this._listeners.get(type) || [];
                const i = l.indexOf(fn);
                if (i >= 0) l.splice(i, 1);
            },
            dispatch(type, ev = {}) {
                (this._listeners.get(type) || []).slice().forEach((fn) => fn(ev));
            },
            querySelector(sel) { return queryAll(this, sel)[0] || null; },
            querySelectorAll(sel) { return queryAll(this, sel); },
            contains(n) { let cur = n; while (cur) { if (cur === this) return true; cur = cur.parentElement; } return false; },
            closest(sel) {
                const cs = String(sel).split('.').filter(Boolean);
                let cur = this;
                while (cur) {
                    const s = classSet(cur.className);
                    if (cs.every((c) => s.has(c))) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
            get ownerDocument() { return doc; },
            get firstChild() { return this.children[0] || null; },
            get lastChild() { return this.children[this.children.length - 1] || null; },
            get nextSibling() {
                if (!this.parentElement) return null;
                const i = this.parentElement.children.indexOf(this);
                return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
            },
            focus() { doc.activeElement = this; },
            blur() { if (doc.activeElement === this) doc.activeElement = body; },
            setSelectionRange() {},
            select() {},
            scrollIntoView() {},
            getRootNode() { return doc; },
            getBoundingClientRect() {
                return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
            },
            get clientWidth() { return computeWidth(this); },
            get offsetWidth() { return computeWidth(this); },
            get clientHeight() { return computeHeight(this); },
            get offsetHeight() { return computeHeight(this); },
            get scrollHeight() {
                const sa = this.children.find((c) => c.classList.contains('xterm-scroll-area'));
                if (sa) return Math.max(this.clientHeight, parseFloat(sa.style.height) || 0);
                return this.clientHeight;
            },
            get scrollTop() { return isHidden(this) ? 0 : this._scrollTop; },
            set scrollTop(v) {
                if (isHidden(this)) { this._scrollTop = 0; return; }
                const max = Math.max(0, this.scrollHeight - this.clientHeight);
                const clamped = Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
                if (clamped !== this._scrollTop) {
                    this._scrollTop = clamped;
                    pendingScrollEvents.add(this);
                }
            },
        };
        el.classList = {
            add: (...cs) => {
                const wasHidden = isHidden(el);
                const s = classSet(el.className);
                cs.forEach((c) => s.add(c));
                el.className = [...s].join(' ');
                if (!wasHidden && isHidden(el)) resetScrollTops(el);
            },
            remove: (...cs) => {
                const wasHidden = isHidden(el);
                const s = classSet(el.className);
                cs.forEach((c) => s.delete(c));
                el.className = [...s].join(' ');
                if (!wasHidden && isHidden(el)) resetScrollTops(el);
            },
            toggle: (c, force) => {
                const wasHidden = isHidden(el);
                const s = classSet(el.className);
                const on = force === undefined ? !s.has(c) : !!force;
                on ? s.add(c) : s.delete(c);
                el.className = [...s].join(' ');
                if (!wasHidden && isHidden(el)) resetScrollTops(el);
                return on;
            },
            contains: (c) => classSet(el.className).has(c),
        };
        if (el.tagName === 'CANVAS') {
            el.getContext = () => null;
        }
        return el;
    }

    function isHidden(el) {
        if (!el || !el.isConnected) return true;
        let cur = el;
        while (cur) {
            if (cur.style && cur.style.display === 'none') return true;
            if (cur.classList && cur.classList.contains('term-wrap') && !cur.classList.contains('active')) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    function resetScrollTops(root) {
        if (root._scrollTop) root._scrollTop = 0;
        for (const c of root.children) resetScrollTops(c);
    }

    function computeWidth(el) {
        if (el.classList.contains('xterm-char-measure-element')) return 32 * cellW;
        if (!el.isConnected) return 0;
        if (el === mainEl) return mainW;
        if (isHidden(el)) return 0;
        if (el.classList.contains('term-wrap')) {
            return mainEl && mainEl.classList.contains('sftp-open')
                ? Math.max(0, mainW - dockReserve(mainEl))
                : mainW;
        }
        if (el.classList.contains('term-inner')) {
            const w = el.parentElement ? computeWidth(el.parentElement) : mainW;
            return Math.max(0, w - 32);
        }
        if (el.style && el.style.width && el.style.width.endsWith('px')) {
            return parseFloat(el.style.width) || 0;
        }
        return el.parentElement ? computeWidth(el.parentElement) : mainW;
    }

    function computeHeight(el) {
        if (el.classList.contains('xterm-char-measure-element')) return cellH;
        if (!el.isConnected || isHidden(el)) return 0;
        if (el.classList.contains('term-inner')) {
            const h = el.parentElement ? computeHeight(el.parentElement) : mainH;
            return Math.max(0, h - 25);
        }
        if (el.style && el.style.height && el.style.height.endsWith('px')) {
            return parseFloat(el.style.height) || 0;
        }
        return el.parentElement ? computeHeight(el.parentElement) : mainH;
    }

    function matchSimple(el, sel) {
        if (sel.startsWith('#')) return el.id === sel.slice(1);
        const mAttr = /^([.\w-]+)?\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
        if (mAttr) {
            if (mAttr[1] && !matchSimple(el, mAttr[1])) return false;
            return el.getAttribute(mAttr[2]) === mAttr[3];
        }
        if (sel.includes('.')) {
            const parts = sel.split('.').filter(Boolean);
            const cs = classSet(el.className);
            return parts.every((c) => cs.has(c));
        }
        return el.tagName === sel.toUpperCase();
    }

    function queryAll(root, sel) {
        const out = [];
        const walk = (n) => {
            for (const c of n.children) {
                if (matchSimple(c, sel)) out.push(c);
                walk(c);
            }
        };
        walk(root);
        return out;
    }

    function findById(root, id) {
        if (root.id === id) return root;
        for (const c of root.children) {
            const r = findById(c, id);
            if (r) return r;
        }
        return null;
    }

    const body = mkEl('BODY');
    const head = mkEl('HEAD');
    mainEl = mkEl('DIV');
    mainEl.id = 'main-area';
    mainEl._cw = mainW;
    mainEl._ch = mainH;
    const cssVars = new Map();
    mainEl.style = {
        setProperty(k, v) { cssVars.set(k, String(v)); },
        getPropertyValue(k) { return cssVars.get(k) || ''; },
    };
    body.appendChild(mainEl);
    for (const id of [
        'tabbar', 'settings-pane', 'sb-conn', 'sb-size', 'sb-encoding', 'search-bar',
        'sftp-conn', 'sftp-breadcrumb', 'sftp-pathbar', 'sftp-body', 'sftp-pin-btn',
        'sftp-resize', 'overlay-sftp', 'sftp-toggle-btn', 'transfer-btn', 'transfer-panel',
        'transfer-window', 'transfer-panel-body', 'transfer-header-count', 'transfer-header-actions',
    ]) {
        const el = mkEl('DIV');
        el.id = id;
        body.appendChild(el);
    }
    const overlay = findById(body, 'overlay-sftp');
    const sftpWin = mkEl('DIV');
    sftpWin.className = 'sftp-window';
    overlay.appendChild(sftpWin);
    const tc = mkEl('SPAN');
    tc.className = 'transfer-count';
    findById(body, 'transfer-btn').appendChild(tc);

    const doc = {
        body,
        head,
        documentElement: body,
        activeElement: body,
        visibilityState: 'visible',
        get defaultView() { return ctx; },
        getElementById: (id) => findById(body, id),
        createElement: (tag) => mkEl(tag),
        createDocumentFragment: () => ({ _fragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
        querySelector: (sel) => (sel === '#overlay-sftp .sftp-window' ? sftpWin : (queryAll(body, sel)[0] || null)),
        querySelectorAll: (sel) => queryAll(body, sel),
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const l = docListeners.get(type) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        },
    };

    const ctx = {
        console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, WeakMap, WeakSet,
        RegExp, Error, Promise, JSON, parseInt, parseFloat, isNaN, isFinite,
        Uint8Array, Uint16Array, Uint32Array, Int32Array, Float32Array, ArrayBuffer,
        crypto: webcrypto,
        navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' },
        devicePixelRatio: 1,
        performance: { now: () => now },
        setTimeout: (fn, delay = 0) => {
            const id = nextTimerId++;
            timers.set(id, { fn, due: now + Math.max(0, Number(delay) || 0) });
            return id;
        },
        clearTimeout: (id) => { timers.delete(id); },
        setInterval: () => 0,
        clearInterval: () => {},
        requestAnimationFrame: (fn) => {
            const id = nextRafId++;
            rafs.set(id, fn);
            return id;
        },
        cancelAnimationFrame: (id) => { rafs.delete(id); },
        getComputedStyle: (el) => ({
            width: `${computeWidth(el)}px`,
            height: `${computeHeight(el)}px`,
            paddingTop: '0px', paddingBottom: '0px', paddingLeft: '0px', paddingRight: '0px',
            getPropertyValue(prop) {
                if (prop === 'width') return `${computeWidth(el)}px`;
                if (prop === 'height') return `${computeHeight(el)}px`;
                return '0px';
            },
        }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
        ResizeObserver: class { observe() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        IntersectionObserver: class { observe() {} disconnect() {} },
        document: doc,
        ipcRenderer: {
            send() {},
            on() {},
            removeListener() {},
            invoke: (cmd) => {
                if (cmd === 'sftp-open') return Promise.resolve({ path: '/home/u', files: [] });
                if (cmd === 'sftp-readdir') return Promise.resolve({ files: [] });
                return Promise.resolve({});
            },
        },
        require: () => ({ clipboard: { writeText() {}, readText: () => '', write() {} } }),
        ClipboardAddon: class { activate() {} dispose() {} },
        WebglAddon: class {
            constructor() { this._canvas = null; }
            activate(term) {
                if (!term || !term.element) return;
                const canvas = doc.createElement('canvas');
                canvas.className = 'xterm-webgl';
                canvas.getBoundingClientRect = () => ({
                    left: 0, top: 0,
                    width: term.cols * cellW,
                    height: term.rows * cellH,
                    right: term.cols * cellW,
                    bottom: term.rows * cellH,
                });
                term.element.appendChild(canvas);
                this._canvas = canvas;
            }
            dispose() {
                if (this._canvas) { this._canvas.remove(); this._canvas = null; }
            }
            onContextLoss() { return { dispose() {} }; }
        },
        getTerminalTheme: () => ({ background: '#282c34', foreground: '#abb2bf' }),
        colorFgbgForBackground: () => '15;0',
        _normalizeFontFamily: (s) => s,
        _normalizeWordSeparators: (v) => (typeof v === 'string' && v ? v : ''),
        _getAccentColor: () => 'rgb(97,175,239)',
        _getAccentColorAlpha: (a) => `rgba(97,175,239,${a})`,
        _clampFontWeight: (v, d) => d,
        _settingsConfig: {},
        ptyBuffers: {},
        GAP_PX: 8,
        Icons: { iconSvg: () => 'svg' },
        escHtml: (s) => String(s),
        escAttr: (s) => String(s),
        showToast() {},
        formatSize: (n) => `${n}B`,
        formatDate: () => 'D',
        LinkOpen: { handleLinkActivate() {}, showLinkTip() {}, hideLinkTip() {} },
        _createWebLinksAddon: () => ({ activate() {}, dispose() {} }),
        saveConfig() {},
        clearAlternateScreen() {},
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const l = winListeners.get(type) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        },
    };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;
    ctx.window.__imeCaretAnchor = { patchTerminal: () => true };

    vm.createContext(ctx);
    installHostBridge(ctx);
    vm.runInContext(XTERM_BUNDLE, ctx, { filename: 'xterm.js' });
    vm.runInContext(FIT_BUNDLE, ctx, { filename: 'addon-fit.js' });
    ctx.Terminal = ctx.TabbyXterm.Terminal;
    ctx.FitAddon = ctx.FitAddon.FitAddon;
    ctx.SearchAddon = class { activate() {} dispose() {} onDidChangeResults() { return { dispose() {} }; } };

    for (const f of [
        'split-layout.js', 'pane-fields.js', 'ssh-attempts.js', 'ssh-connect-orchestrator.js', 'tab-title-utils.js',
        'font-governance.js', 'terminal.js', 'terminal-search.js', 'tabstrip-layout.js', 'sftp-transfer-guard.js', 'tabs.js', 'ipc.js', 'split.js',
        'sftp-path.js', 'transfer-manager.js', 'sftp.js',
    ]) {
        vm.runInContext(src(f), ctx, { filename: f });
    }
    ctx.TabManager = vm.runInContext('TabManager', ctx);
    ctx.SFTP = vm.runInContext('SFTP', ctx);
    ctx._wireSmoothCursorWebgl = () => ({ _adapter: null, setOptions() {}, dispose() {} });

    function flushFrames() {
        for (let pass = 0; pass < 20; pass++) {
            let ran = false;
            if (pendingScrollEvents.size) {
                const targets = [...pendingScrollEvents];
                pendingScrollEvents.clear();
                for (const t of targets) t.dispatch('scroll', {});
                ran = true;
            }
            for (const [id, fn] of [...rafs]) {
                rafs.delete(id);
                fn();
                ran = true;
            }
            if (!ran) break;
        }
    }

    function advance(ms) {
        const target = now + ms;
        while (true) {
            let nextId = null;
            let nextDue = Infinity;
            for (const [id, t] of timers) {
                if (t.due <= target && t.due < nextDue) { nextDue = t.due; nextId = id; }
            }
            if (nextId === null) break;
            const entry = timers.get(nextId);
            timers.delete(nextId);
            now = entry.due;
            entry.fn();
            flushFrames();
        }
        now = target;
        flushFrames();
    }

    function makeRealTab(id, backendId, type = 'ssh') {
        const tab = { id, name: id, type, connected: true };
        ctx.TabManager.tabs.push(tab);
        ctx.wireTerminal(tab, backendId);
        // Pin deterministic cell metrics matching cellW x cellH.
        const cs = tab.term._core._charSizeService;
        cs.width = cellW;
        cs.height = cellH;
        const dims = tab.term._core._renderService.dimensions;
        dims.css.cell.width = cellW;
        dims.css.cell.height = cellH;
        dims.css.canvas.width = tab.term.cols * cellW;
        dims.css.canvas.height = tab.term.rows * cellH;
        return tab;
    }

    return { ctx, mainEl, advance, flushFrames, makeRealTab };
}

test('real vendored xterm.js: 70-char line in SFTP-open tab never wraps or changes line count on switch from non-SFTP tab, and scroll stays synced', async () => {
    const env = createRealXtermSftpEnv({ mainW: 1076, mainH: 600, cellW: 8, cellH: 16 });
    const tabA = env.makeRealTab('tab_plain', 'bk_plain', 'local');
    const tabB = env.makeRealTab('tab_sftp', 'bk_sftp', 'ssh');
    try {
    // Settle tab A at full width (128 cols).
    env.ctx.TabManager.switchTo('tab_plain');
    env.advance(100);
    assert.equal(tabA.term.cols, 128);

    // Switch to tab B, open SFTP, settle at SFTP-open width (87 cols).
    env.ctx.TabManager.switchTo('tab_sftp');
    env.advance(100);
    await env.ctx.SFTP.open('bk_sftp');
    env.advance(700);
    assert.equal(tabB.term.cols, 87, 'tab B settled at 87 cols with SFTP open');

    // Write scrollback + a 70-character line (shorter than 87 cols, longer than the
    // buggy 45-col double-shrunk width that caused Issue #82's transient wrap).
    const longLine = 'A'.repeat(70);
    let output = '';
    for (let i = 0; i < 60; i++) output += `hist-${i}\r\n`;
    output += longLine;
    tabB.term._core.writeSync(output);
    env.flushFrames();

    const countNonEmptyRows = (term) => {
        const buf = term.buffer.active;
        let n = 0;
        for (let i = 0; i < buf.length; i++) {
            const line = buf.getLine(i);
            if (line && line.translateToString(true).length > 0) n++;
        }
        return n;
    };
    const isLongLineWrapped = (term) => {
        const buf = term.buffer.active;
        for (let i = 0; i < buf.length; i++) {
            const line = buf.getLine(i);
            if (!line) continue;
            const text = line.translateToString(true);
            if (text.startsWith('AAAA')) {
                const next = buf.getLine(i + 1);
                return !!(next && next.isWrapped);
            }
        }
        return true;
    };

    const baselineRows = countNonEmptyRows(tabB.term);
    assert.equal(isLongLineWrapped(tabB.term), false, 'baseline: 70-char line fits on 1 row at 87 cols');

    // Switch to non-SFTP tab A, emit background output on B so scroll sync is also exercised.
    env.ctx.TabManager.switchTo('tab_plain');
    env.advance(100);
    assert.equal(tabA.term.cols, 128, 'tab A kept 128 cols on switch from SFTP-open tab');
    tabB.term._core.writeSync('\r\nbg-1\r\nbg-2');
    env.flushFrames();
    const expectedRows = baselineRows + 2;

    // Switch back from non-SFTP tab A -> SFTP-open tab B and verify dock state
    // at the exact moment wrap_tab_sftp becomes active, plus WebGL canvas presence
    // and zero wrapping/fluctuation across 0..1000ms.
    const wrapB = env.ctx.document.getElementById('wrap_tab_sftp');
    const showSnapshots = [];
    const origAdd = wrapB.classList.add.bind(wrapB.classList);
    wrapB.classList.add = (...cs) => {
        if (cs.includes('active')) {
            showSnapshots.push({
                sftpOpenOnShow: env.mainEl.classList.contains('sftp-open'),
                sftpAnimatingOnShow: env.mainEl.classList.contains('sftp-animating'),
                globalSftpAnimating: env.ctx._sftpAnimating,
            });
        }
        return origAdd(...cs);
    };

    env.ctx.TabManager.switchTo('tab_sftp');
    assert.equal(showSnapshots.length, 1);
    assert.deepEqual(showSnapshots[0], {
        sftpOpenOnShow: true,
        sftpAnimatingOnShow: false,
        globalSftpAnimating: false,
    }, 'sftp-open is already applied with no animation before wrap_tab_sftp becomes active');
    const webglCanvas = tabB.term.element.querySelector('canvas');
    assert.ok(webglCanvas, 'WebGL canvas is mounted so pre-fix predictive resize would have fired');
    assert.equal(webglCanvas.getBoundingClientRect().width, 87 * 8, 'WebGL canvas tracks live terminal width');

    const samples = [0, 10, 100, 120, 320, 450];
    for (const dt of samples) {
        if (dt > 0) env.advance(dt);
        assert.equal(env.ctx._sftpAnimating, false, `_sftpAnimating stays false at +${dt}ms`);
        assert.equal(env.mainEl.classList.contains('sftp-animating'), false, `no sftp-animating at +${dt}ms`);
        assert.equal(env.mainEl.classList.contains('sftp-open'), true, `sftp-open stays set at +${dt}ms`);
        assert.equal(tabB.term.cols, 87, `tab B cols must remain 87 at +${dt}ms`);
        assert.equal(isLongLineWrapped(tabB.term), false, `70-char line must NEVER wrap at +${dt}ms`);
        assert.equal(countNonEmptyRows(tabB.term), expectedRows, `visible non-empty row count must never fluctuate at +${dt}ms`);
        assert.equal(tabB.term.buffer.active.viewportY, tabB.term.buffer.active.baseY, `scroll stays synced at bottom at +${dt}ms`);
    }

    // Also verify intentionally scrolled-up position survives SFTP <-> non-SFTP switch.
    tabB.term.scrollLines(-15);
    env.flushFrames();
    const scrolledY = tabB.term.buffer.active.viewportY;
    assert.ok(scrolledY < tabB.term.buffer.active.baseY, 'staging: scrolled up');

    env.ctx.TabManager.switchTo('tab_plain');
    env.advance(50);
    env.ctx.TabManager.switchTo('tab_sftp');
    env.advance(600);
    assert.equal(tabB.term.cols, 87);
    assert.equal(isLongLineWrapped(tabB.term), false);
    assert.equal(tabB.term.buffer.active.viewportY, scrolledY, 'scrolled-up position preserved across SFTP tab switch');
    } finally {
        tabA.term.dispose();
        tabB.term.dispose();
    }
});
