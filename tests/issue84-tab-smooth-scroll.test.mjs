// Issue #84: smooth horizontal scrolling for the overflowing tab strip.
//
// REAL: src/renderer/tabstrip-scroll.js, src/renderer/reduced-motion.js,
// src/renderer/tabstrip-layout.js, src/renderer/tabs.js (via renderer-vm.mjs),
// plus HTML/CSS wiring checks against src/renderer.html and src/renderer/app.css.
// FAKED: controllable async rAF clock with Blink-order coalesced async 'scroll'
// delivery (scroll events flush before rAF with inOwnWrite === false), viewport
// scrollLeft supporting integer and fractional DPR quantization plus Blink's
// subpixel ceiling, and minimal DOM/IPC stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVm, wiredTab } from './helpers/renderer-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const read = (f) => readFileSync(path.join(root, f), 'utf8');
const require = createRequire(import.meta.url);

const {
    TAB_STRIP_SCROLL_TAU_MS,
    TAB_STRIP_SCROLL_MAX_DT_MS,
    normalizeTabStripWheelDelta,
    createTabStripScroller,
} = require('../src/renderer/tabstrip-scroll.js');
const { createReducedMotionController } = require('../src/renderer/reduced-motion.js');

// Deterministic controllable rAF scheduler with Blink-order coalesced async
// 'scroll' event delivery (scroll events dispatch before rAF callbacks).
function createFrameClock(startMs = 1000) {
    let nowMs = startMs;
    let nextId = 1;
    const pending = new Map();
    const pendingScrolls = new Set();
    let requestCalls = 0;
    let cancelCalls = 0;
    let scrollEventsDispatched = 0;

    function flushScrolls() {
        if (pendingScrolls.size === 0) return 0;
        const targets = [...pendingScrolls];
        pendingScrolls.clear();
        for (const target of targets) {
            scrollEventsDispatched += 1;
            target.dispatch('scroll', {});
        }
        return targets.length;
    }

    return {
        now: () => nowMs,
        queueScroll: (target) => { pendingScrolls.add(target); },
        flushScrolls,
        scrollDispatchCount: () => scrollEventsDispatched,
        requestFrame(cb) {
            requestCalls += 1;
            const id = nextId++;
            pending.set(id, cb);
            return id;
        },
        cancelFrame(id) {
            cancelCalls += 1;
            pending.delete(id);
        },
        pendingCount: () => pending.size,
        requestCount: () => requestCalls,
        cancelCount: () => cancelCalls,
        step(dtMs = 16.67) {
            flushScrolls();
            nowMs += dtMs;
            const batch = [...pending.entries()];
            pending.clear();
            for (const [, cb] of batch) cb(nowMs);
            return batch.length;
        },
        stepWithTimestamp(ts) {
            flushScrolls();
            const batch = [...pending.entries()];
            pending.clear();
            for (const [, cb] of batch) cb(ts);
            return batch.length;
        },
        drain(dtMs = 16.67, maxFrames = 200) {
            let frames = 0;
            while ((pending.size > 0 || pendingScrolls.size > 0) && frames < maxFrames) {
                if (pending.size === 0) {
                    flushScrolls();
                    break;
                }
                this.step(dtMs);
                frames += 1;
            }
            flushScrolls();
            return frames;
        },
    };
}

// Viewport fake supporting exact float scrollLeft OR Blink-faithful DPR
// quantization (DPR = 1 truncation, 1.25 / 1.5 / 2 device-pixel snapping),
// optional Blink subpixel max ceiling (up to 1px below integer scrollWidth -
// clientWidth), and coalesced async 'scroll' event queueing.
function createFakeViewport({
    scrollWidth = 1000,
    clientWidth = 400,
    initialScrollLeft = 0,
    dpr = null,
    maxCeilingOffset = 0,
    clock = null,
    syncScrollEvent = false,
} = {}) {
    let _scrollLeft = initialScrollLeft;
    const listeners = new Map();

    function quantize(v) {
        if (!Number.isFinite(dpr) || dpr <= 0) return v;
        if (dpr === 1) return Math.trunc(v);
        return Math.round(v * dpr) / dpr;
    }

    function effectiveMax(el) {
        const rawMax = Math.max(0, el.scrollWidth - el.clientWidth);
        if (rawMax <= 0) return 0;
        return Math.max(0, quantize(Math.max(0, rawMax - maxCeilingOffset)));
    }

    const vp = {
        scrollWidth,
        clientWidth,
        get scrollLeft() { return _scrollLeft; },
        set scrollLeft(v) {
            const ceil = effectiveMax(this);
            let next = Math.max(0, Math.min(ceil, Number(v) || 0));
            next = Math.min(ceil, quantize(next));
            const changed = next !== _scrollLeft;
            _scrollLeft = next;
            if (changed) {
                if (syncScrollEvent) this.dispatch('scroll', {});
                else if (clock) clock.queueScroll(this);
            }
        },
        setExternalScrollLeft(v, { emitScroll = true, asyncScroll = false } = {}) {
            const ceil = effectiveMax(this);
            let next = Math.max(0, Math.min(ceil, Number(v) || 0));
            next = Math.min(ceil, quantize(next));
            _scrollLeft = next;
            if (emitScroll) {
                if (asyncScroll && clock) clock.queueScroll(this);
                else this.dispatch('scroll', {});
            }
        },
        // Simulates Blink clamping scrollLeft when scrollWidth shrinks mid-glide.
        shrinkScrollWidth(nextScrollWidth, { emitScroll = true, asyncScroll = true } = {}) {
            this.scrollWidth = nextScrollWidth;
            const ceil = effectiveMax(this);
            if (_scrollLeft > ceil) {
                _scrollLeft = ceil;
                if (emitScroll) {
                    if (asyncScroll && clock) clock.queueScroll(this);
                    else this.dispatch('scroll', {});
                }
            }
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type) || [];
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type, ev = {}) {
            for (const fn of (listeners.get(type) || []).slice()) fn(ev);
        },
    };
    return vp;
}

function makeMediaQuery(initial = false) {
    const subs = new Set();
    return {
        matches: initial,
        addEventListener(type, fn) { if (type === 'change') subs.add(fn); },
        removeEventListener(type, fn) { if (type === 'change') subs.delete(fn); },
        setMatches(next) {
            this.matches = next;
            for (const fn of [...subs]) fn({ matches: next });
        },
        listenerCount: () => subs.size,
    };
}

// ── Pure unit tests: wheel normalization & smooth scroller state machine ─────

test('normalizeTabStripWheelDelta maps dominant axis and deltaMode units accurately', () => {
    const vp = { clientWidth: 320 };
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 100, deltaX: 0, deltaMode: 0 }, vp), 100);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 0, deltaX: -80, deltaMode: 0 }, vp), -80);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 12, deltaX: -45, deltaMode: 0 }, vp), -45);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 45, deltaX: -45, deltaMode: 0 }, vp), 45);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 3, deltaX: 0, deltaMode: 1 }, vp), 120);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 1, deltaX: 0, deltaMode: 2 }, vp), 320);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: 0, deltaX: 0 }, vp), 0);
    assert.equal(normalizeTabStripWheelDelta({ deltaY: NaN, deltaX: undefined }, vp), 0);
    assert.equal(normalizeTabStripWheelDelta(null, vp), 0);
});

test('smooth wheel scroll steps monotonically, decelerates, settles at exact target, and stops rAF cleanly', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock });
    let updates = 0;
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
        onUpdate: () => { updates += 1; },
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    scroller.scrollBy(120);
    assert.equal(scroller.isAnimating(), true);
    assert.equal(scroller.getTarget(), 120);
    assert.equal(vp.scrollLeft, 0, 'does not snap synchronously before first frame');
    assert.equal(clock.pendingCount(), 1, 'schedules exactly one rAF');

    const frames = clock.drain(16.67, 100);
    assert.ok(frames >= 5 && frames < 60, `settled in reasonable frame count, got ${frames}`);
    assert.equal(vp.scrollLeft, 120, 'settles at exact target');
    assert.equal(scroller.isAnimating(), false, 'animation stopped after settle');
    assert.equal(clock.pendingCount(), 0, 'zero idle rAF left scheduled after settle');
    assert.ok(updates >= frames, 'onUpdate fired across progression and final settle');
    assert.ok(clock.scrollDispatchCount() >= frames, 'async Blink scroll events fired outside inOwnWrite without cancelling');

    // Verify no extra frames run if clock continues ticking while idle.
    const reqBeforeIdle = clock.requestCount();
    assert.equal(clock.step(16.67), 0);
    assert.equal(clock.requestCount(), reqBeforeIdle, 'zero idle rAF spinning');

    // Step-by-step monotonic + deceleration check from 120 -> 320.
    scroller.scrollBy(200);
    const deltas = [];
    let prev = vp.scrollLeft;
    for (let i = 0; i < 6; i++) {
        clock.step(16.67);
        assert.ok(vp.scrollLeft > prev, `frame ${i + 1} advances forward`);
        assert.ok(vp.scrollLeft < 320, `frame ${i + 1} has not teleported to target yet`);
        deltas.push(vp.scrollLeft - prev);
        prev = vp.scrollLeft;
    }
    assert.ok(deltas[0] > deltas[2] && deltas[2] > deltas[5], 'exponential ease-out decelerates smoothly');
    clock.drain(16.67, 100);
    assert.equal(vp.scrollLeft, 320);
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.pendingCount(), 0);
    scroller.dispose();
});

test('smooth curve is frame-rate independent across 60Hz and 120Hz and clamps huge dt stalls', () => {
    const clock60 = createFrameClock(1000);
    const vp60 = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock: clock60 });
    const s60 = createTabStripScroller(vp60, {
        requestFrame: clock60.requestFrame,
        cancelFrame: clock60.cancelFrame,
        now: clock60.now,
        isReducedMotion: () => false,
    });
    vp60.addEventListener('scroll', () => s60.handleScrollEvent());

    const clock120 = createFrameClock(1000);
    const vp120 = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock: clock120 });
    const s120 = createTabStripScroller(vp120, {
        requestFrame: clock120.requestFrame,
        cancelFrame: clock120.cancelFrame,
        now: clock120.now,
        isReducedMotion: () => false,
    });
    vp120.addEventListener('scroll', () => s120.handleScrollEvent());

    s60.scrollBy(300);
    s120.scrollBy(300);
    for (let i = 0; i < 4; i++) clock60.step(16);
    for (let i = 0; i < 8; i++) clock120.step(8);
    assert.ok(Math.abs(vp60.scrollLeft - vp120.scrollLeft) < 0.01,
        `60Hz (${vp60.scrollLeft}) and 120Hz (${vp120.scrollLeft}) match at same elapsed time`);

    // Stall clamp: a 2000ms gap between frames only advances MAX_DT_MS (50ms).
    const beforeStall = vp60.scrollLeft;
    const expectedAfterClamp = beforeStall + (300 - beforeStall) * (1 - Math.exp(-TAB_STRIP_SCROLL_MAX_DT_MS / TAB_STRIP_SCROLL_TAU_MS));
    clock60.step(2000);
    assert.ok(Math.abs(vp60.scrollLeft - expectedAfterClamp) < 0.01, 'huge dt stall is clamped instead of teleporting');
    assert.equal(s60.isAnimating(), true);

    s60.dispose();
    s120.dispose();
});

test('non-monotonic, zero-delta, and undefined rAF timestamps make steady progress without regressing lastFrameAt', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock });
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    scroller.scrollBy(300);
    // Frame 1 at ts=1016 (dt=16)
    clock.stepWithTimestamp(1016);
    const after1 = vp.scrollLeft;
    assert.ok(after1 > 0);
    // Frame 2 with identical ts=1016 (dt=0 -> nominal fallback)
    clock.stepWithTimestamp(1016);
    const after2 = vp.scrollLeft;
    assert.ok(after2 > after1, 'zero dt falls back to nominal frame step');
    // Frame 3 with backward ts=990 (non-monotonic -> nominal fallback, lastFrameAt stays 1016)
    clock.stepWithTimestamp(990);
    const after3 = vp.scrollLeft;
    assert.ok(after3 > after2, 'non-monotonic timestamp still advances cleanly');
    // Frame 4 at ts=1032 must use dt = 1032 - 1016 = 16ms (NOT 1032 - 990 = 42ms!).
    const expectedAfter4 = after3 + (300 - after3) * (1 - Math.exp(-16 / TAB_STRIP_SCROLL_TAU_MS));
    clock.stepWithTimestamp(1032);
    assert.ok(Math.abs(vp.scrollLeft - expectedAfter4) < 0.01,
        'lastFrameAt did not regress on backward timestamp');

    // Frame 5..N with undefined timestamp (e.g. minimal test harness) settles cleanly.
    let undefinedFrames = 0;
    while (clock.pendingCount() > 0 && undefinedFrames < 100) {
        clock.stepWithTimestamp(undefined);
        undefinedFrames += 1;
    }
    assert.equal(vp.scrollLeft, 300, 'undefined rAF timestamps still converge cleanly');
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.pendingCount(), 0);
    scroller.dispose();
});

test('scrollTo ignores non-finite inputs (NaN, Infinity, -Infinity, null, undefined) instead of snapping to 0', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, initialScrollLeft: 180, clock });
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });

    for (const bad of [NaN, Infinity, -Infinity, undefined, null, 'not-a-number']) {
        scroller.scrollTo(bad);
        assert.equal(vp.scrollLeft, 180, `scrollTo(${String(bad)}) leaves scrollLeft untouched`);
        assert.equal(scroller.isAnimating(), false);
        assert.equal(clock.requestCount(), 0);
    }
    scroller.dispose();
});

test('rapid consecutive wheel deltas accumulate on one shared target before frame 1 and mid-flight without dropping deltas or stacking rAFs', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1200, clientWidth: 400, clock }); // maxScroll = 800
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    // Three rapid notches BEFORE the first animation frame fires.
    scroller.scrollBy(100);
    scroller.scrollBy(100);
    scroller.scrollBy(100);
    assert.equal(scroller.getTarget(), 300, 'all three pre-frame deltas accumulated');
    assert.equal(clock.pendingCount(), 1, 'still exactly one rAF scheduled');

    // Step two frames mid-flight, then add two more notches.
    clock.step(16);
    const afterFrame1 = vp.scrollLeft;
    assert.ok(afterFrame1 > 0 && afterFrame1 < 300);
    clock.step(16);
    const afterFrame2 = vp.scrollLeft;
    assert.ok(afterFrame2 > afterFrame1 && afterFrame2 < 300);

    scroller.scrollBy(100);
    scroller.scrollBy(50);
    assert.equal(scroller.getTarget(), 450, 'mid-flight deltas accumulate onto shared target (300 + 150), not current scrollLeft');
    assert.equal(clock.pendingCount(), 1, 'still a single rAF loop');

    // Reverse direction mid-flight: 450 - 200 = 250.
    clock.step(16);
    scroller.scrollBy(-200);
    assert.equal(scroller.getTarget(), 250, 'direction reversal updates shared target smoothly');

    clock.drain(16.67, 120);
    assert.equal(vp.scrollLeft, 250, 'settles at exact accumulated sum 100+100+100+100+50-200 = 250');
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.pendingCount(), 0);
    scroller.dispose();
});

test('target clamping prevents overshoot buildup at both [0, maxScrollLeft] bounds and skips rAF when non-overflowing', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 650, clientWidth: 400, clock }); // maxScroll = 250
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    // Scrolling left while already at 0 schedules zero rAFs.
    scroller.scrollBy(-100);
    assert.equal(vp.scrollLeft, 0);
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.requestCount(), 0);

    // Spinning far past the right edge clamps target to 250 on every notch.
    for (let i = 0; i < 8; i++) scroller.scrollBy(100);
    assert.equal(scroller.getTarget(), 250, 'target clamped to maxScrollLeft');
    clock.step(16);
    assert.ok(vp.scrollLeft > 0 && vp.scrollLeft <= 250);

    // Immediately scrolling left by 100 moves target straight to 150 (no phantom overshoot to burn off).
    scroller.scrollBy(-100);
    assert.equal(scroller.getTarget(), 150, 'reverse scroll reacts immediately from clamped maxScrollLeft');
    clock.drain(16.67, 120);
    assert.equal(vp.scrollLeft, 150);
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.pendingCount(), 0);

    // Non-overflowing strip (scrollWidth <= clientWidth): zero rAFs.
    const vpNoOverflow = createFakeViewport({ scrollWidth: 350, clientWidth: 400, clock });
    const reqStart = clock.requestCount();
    const s2 = createTabStripScroller(vpNoOverflow, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    s2.scrollBy(100);
    assert.equal(vpNoOverflow.scrollLeft, 0);
    assert.equal(s2.isAnimating(), false);
    assert.equal(clock.requestCount(), reqStart, 'non-overflowing strip never schedules rAF');
    scroller.dispose();
    s2.dispose();
});

test('Blink-faithful async scroll events at DPR 1, 1.25, and 1.5 progress cleanly without self-cancelling and still cancel on real external scroll', () => {
    for (const cfg of [
        { dpr: 1, maxCeilingOffset: 0, label: 'DPR 1.0 (integer truncation)' },
        { dpr: 1.25, maxCeilingOffset: 0.8, label: 'DPR 1.25 (0.8px steps, subpixel ceiling)' },
        { dpr: 1.5, maxCeilingOffset: 0.67, label: 'DPR 1.5 (0.67px steps, subpixel ceiling)' },
    ]) {
        const clock = createFrameClock(1000);
        const vp = createFakeViewport({
            scrollWidth: 1000,
            clientWidth: 400,
            dpr: cfg.dpr,
            maxCeilingOffset: cfg.maxCeilingOffset,
            clock,
        });
        const scroller = createTabStripScroller(vp, {
            requestFrame: clock.requestFrame,
            cancelFrame: clock.cancelFrame,
            now: clock.now,
            isReducedMotion: () => false,
        });
        vp.addEventListener('scroll', () => scroller.handleScrollEvent());

        // Small 2ms frames + async scroll flushes (inOwnWrite === false!) must never
        // stall on DPR quantization or falsely cancel on Blink's async scroll echo.
        scroller.scrollBy(200);
        for (let i = 0; i < 4; i++) clock.step(2);
        assert.equal(scroller.isAnimating(), true, `${cfg.label}: async own-write scroll echoes do not cancel glide`);
        assert.ok(vp.scrollLeft > 0, `${cfg.label}: logical float state advances past quantization`);
        assert.ok(clock.scrollDispatchCount() > 0, `${cfg.label}: async scroll handler actually executed`);

        const frames = clock.drain(16.67, 100);
        assert.ok(frames < 60, `${cfg.label}: converged cleanly in ${frames} frames`);
        assert.equal(vp.scrollLeft, 200, `${cfg.label}: settled at target 200`);
        assert.equal(scroller.isAnimating(), false);
        assert.equal(clock.pendingCount(), 0);

        // Scroll all the way into Blink's subpixel right ceiling and verify clean settle.
        scroller.scrollBy(900);
        const edgeFrames = clock.drain(16.67, 100);
        assert.ok(edgeFrames < 60, `${cfg.label}: edge glide converged in ${edgeFrames} frames`);
        assert.ok(vp.scrollLeft >= 600 - 1 && vp.scrollLeft <= 600, `${cfg.label}: landed at right ceiling (${vp.scrollLeft})`);
        assert.equal(scroller.isAnimating(), false);
        assert.equal(clock.pendingCount(), 0);

        // Real external scroll during an active glide cancels immediately on async scroll delivery.
        scroller.scrollBy(-400);
        clock.step(16.67);
        assert.equal(scroller.isAnimating(), true);
        vp.setExternalScrollLeft(120, { emitScroll: true, asyncScroll: true });
        clock.flushScrolls();
        assert.equal(scroller.isAnimating(), false, `${cfg.label}: async external scroll cancels glide`);
        assert.equal(vp.scrollLeft, 120);
        assert.equal(clock.pendingCount(), 0);

        scroller.dispose();
    }
});

test('active reclamp() and mid-glide maxScrollLeft shrink: wall settle, fractional-DPR left glide, and external jump to max', () => {
    // (i) Scrolling RIGHT into a shrunk wall settles cleanly with 0 lingering rAFs.
    {
        const clock = createFrameClock(1000);
        const vp = createFakeViewport({
            scrollWidth: 1000, clientWidth: 400, initialScrollLeft: 560,
            dpr: 1.5, maxCeilingOffset: 0.67, clock,
        });
        const scroller = createTabStripScroller(vp, {
            requestFrame: clock.requestFrame,
            cancelFrame: clock.cancelFrame,
            now: clock.now,
            isReducedMotion: () => false,
        });
        vp.addEventListener('scroll', () => scroller.handleScrollEvent());

        scroller.scrollBy(40); // 560 -> 600
        clock.step(16.67); // lastWritten ~ 570
        assert.equal(scroller.isAnimating(), true);

        // Tab collapses: max shrinks from 600 to 520; Blink clamps vp.scrollLeft to 519.33.
        vp.shrinkScrollWidth(920, { emitScroll: true, asyncScroll: true });
        scroller.reclamp();
        assert.equal(scroller.isAnimating(), false, 'shrunk wall settles right-bound glide immediately');
        assert.ok(Math.abs(vp.scrollLeft - (520 - 0.67)) < 0.05);
        assert.equal(clock.pendingCount(), 0);
        scroller.dispose();
    }

    // (ii) Scrolling LEFT away from a shrunk wall under fractional-DPR (max - 0.67)
    // continues smoothly to target without false cancel across reclamp, async scroll, and step.
    for (const order of ['reclamp-first', 'scroll-first', 'step-first']) {
        const clock2 = createFrameClock(1000);
        const vp2 = createFakeViewport({
            scrollWidth: 1000, clientWidth: 400, initialScrollLeft: 590,
            dpr: 1.5, maxCeilingOffset: 0.67, clock: clock2,
        });
        const s2 = createTabStripScroller(vp2, {
            requestFrame: clock2.requestFrame,
            cancelFrame: clock2.cancelFrame,
            now: clock2.now,
            isReducedMotion: () => false,
        });
        vp2.addEventListener('scroll', () => s2.handleScrollEvent());

        s2.scrollBy(-290); // 590 -> 300
        clock2.step(4); // lastWritten ~ 569.67 (> new max 520)
        assert.ok(vp2.scrollLeft > 540, `order=${order}: still above new max before shrink`);
        assert.equal(s2.isAnimating(), true);

        // Shrink scrollWidth -> max becomes 520, Blink clamps vp2.scrollLeft to 519.33.
        // For step-first, suppress the scroll event so step() itself reconciles the clamp first.
        vp2.shrinkScrollWidth(920, { emitScroll: order !== 'step-first', asyncScroll: true });
        assert.ok(Math.abs(vp2.scrollLeft - (520 - 0.67)) < 0.05);

        if (order === 'reclamp-first') {
            s2.reclamp();
            assert.equal(s2.isAnimating(), true, 'reclamp-first: left glide survives fractional-DPR shrink clamp');
            clock2.flushScrolls();
            assert.equal(s2.isAnimating(), true, 'reclamp-first: subsequent async scroll echo keeps glide alive');
        } else if (order === 'scroll-first') {
            clock2.flushScrolls();
            assert.equal(s2.isAnimating(), true, 'scroll-first: async shrink-clamp scroll event keeps left glide alive');
            s2.reclamp();
            assert.equal(s2.isAnimating(), true, 'scroll-first: subsequent reclamp keeps left glide alive');
        } else {
            // step-first without prior reclamp or flushScrolls
            clock2.step(16.67);
            assert.equal(s2.isAnimating(), true, 'step-first: step() syncs shrink-clamp and continues left glide');
        }

        clock2.drain(16.67, 120);
        assert.equal(vp2.scrollLeft, 300, `order=${order}: left glide finishes at exact target 300`);
        assert.equal(s2.isAnimating(), false);
        assert.equal(clock2.pendingCount(), 0);
        s2.dispose();
    }

    // (iii) External scroll jumping to === max BEFORE reclamp() cancels cleanly without clobbering.
    {
        const clock = createFrameClock(1000);
        const vp = createFakeViewport({ scrollWidth: 900, clientWidth: 400, initialScrollLeft: 100, clock }); // max = 500
        const scroller = createTabStripScroller(vp, {
            requestFrame: clock.requestFrame,
            cancelFrame: clock.cancelFrame,
            now: clock.now,
            isReducedMotion: () => false,
        });

        scroller.scrollBy(100); // 100 -> 200
        clock.step(16.67); // lastWritten ~ 126 <= max 500
        assert.equal(scroller.isAnimating(), true);

        // External scroll jumps straight to === max (500) with no scroll event before reclamp().
        vp.setExternalScrollLeft(500, { emitScroll: false });
        scroller.reclamp();
        assert.equal(scroller.isAnimating(), false, 'external jump to === max cancels animation inside reclamp()');
        assert.equal(vp.scrollLeft, 500, 'reclamp() does not clobber external right-edge scroll');
        assert.equal(clock.pendingCount(), 0);
        clock.step(16.67);
        assert.equal(vp.scrollLeft, 500, 'subsequent tick never pulls scrollLeft back toward old target');
        scroller.dispose();
    }
});

test('external/manual scroll cancels active animation cleanly (both with and without scroll event)', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock });
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    // Case 1: external scroll + scroll event mid-flight.
    scroller.scrollBy(400);
    clock.step(16);
    assert.equal(scroller.isAnimating(), true);
    const cancelsBefore = clock.cancelCount();

    vp.setExternalScrollLeft(220, { emitScroll: true });
    assert.equal(scroller.isAnimating(), false, 'scroll event immediately cancels animation');
    assert.equal(scroller.getTarget(), 220, 'target synced to external position');
    assert.equal(clock.pendingCount(), 0, 'pending rAF cancelled');
    assert.equal(clock.cancelCount(), cancelsBefore + 1, 'cancelAnimationFrame called');
    assert.equal(vp.scrollLeft, 220, 'external position preserved');

    // Case 2: silent external scroll (no scroll event) detected on next rAF tick.
    scroller.scrollBy(300); // target 520
    clock.step(16);
    assert.equal(scroller.isAnimating(), true);
    vp.setExternalScrollLeft(50, { emitScroll: false });
    clock.step(16);
    assert.equal(scroller.isAnimating(), false, 'next tick detects external drift and yields');
    assert.equal(vp.scrollLeft, 50, 'does not overwrite silent external scroll');
    assert.equal(clock.pendingCount(), 0);

    // Case 3: silent external scroll BEFORE next wheel event rebases from live scrollLeft.
    scroller.scrollBy(300); // target 350
    clock.step(16);
    vp.setExternalScrollLeft(400, { emitScroll: false });
    scroller.scrollBy(100); // must rebase to 400 + 100 = 500, NOT stale 350 + 100 = 450
    assert.equal(scroller.getTarget(), 500, 'new wheel rebases on live external scrollLeft');
    clock.drain(16.67, 100);
    assert.equal(vp.scrollLeft, 500);
    assert.equal(clock.pendingCount(), 0);
    scroller.dispose();
});

test('immediateLead handles pre-Frame-1 active wheel, leftward direction (dir=-1), and tiny rem <= 1px', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock }); // max = 600
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        isReducedMotion: () => false,
    });
    vp.addEventListener('scroll', () => scroller.handleScrollEvent());

    // Pre-Frame-1 wheel (active === true, lastFrameAt === null) followed by immediateLead nudge.
    scroller.scrollBy(100);
    assert.equal(vp.scrollLeft, 0);
    scroller.scrollBy(50, { immediateLead: true });
    assert.ok(vp.scrollLeft > 0 && vp.scrollLeft < 150, 'immediateLead still steps synchronously when pre-Frame-1 scroll is pending');
    assert.equal(scroller.getTarget(), 150);
    clock.drain(16.67, 120);
    assert.equal(vp.scrollLeft, 150);

    // Leftward nudge (dir = -1 -> delta = -50).
    scroller.scrollBy(-50, { immediateLead: true });
    assert.ok(vp.scrollLeft < 150 && vp.scrollLeft > 100, 'leftward immediateLead steps synchronously toward 100');
    assert.equal(scroller.getTarget(), 100);
    clock.drain(16.67, 120);
    assert.equal(vp.scrollLeft, 100);

    // Tiny remaining distance <= 1px (599.2 -> 600) settles synchronously with zero rAF.
    vp.setExternalScrollLeft(599.2, { emitScroll: false });
    const reqBefore = clock.requestCount();
    scroller.scrollBy(50, { immediateLead: true });
    assert.equal(vp.scrollLeft, 600, 'tiny rem <= 1px settles immediately on lead step');
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.requestCount(), reqBefore, 'no rAF scheduled when lead step reaches target');
    scroller.dispose();
});

test('reduced motion scrolls immediately with zero rAF and snaps mid-flight when toggled live', () => {
    const clock = createFrameClock(1000);
    const vp = createFakeViewport({ scrollWidth: 1000, clientWidth: 400, clock });
    const mq = makeMediaQuery(true);
    const scroller = createTabStripScroller(vp, {
        requestFrame: clock.requestFrame,
        cancelFrame: clock.cancelFrame,
        now: clock.now,
        reducedMotionQuery: mq,
    });

    // Reduced motion ON: immediate clamped write, zero rAF.
    scroller.scrollBy(180);
    assert.equal(vp.scrollLeft, 180, 'instant scroll when reduced motion is active');
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.requestCount(), 0, 'zero rAF scheduled under reduced motion');

    // Clamping still enforced under reduced motion.
    scroller.scrollBy(9999);
    assert.equal(vp.scrollLeft, 600, 'clamped to maxScrollLeft under reduced motion');
    assert.equal(clock.requestCount(), 0);

    // Toggle reduced motion OFF -> smooth scrolling engages.
    mq.setMatches(false);
    scroller.scrollBy(-300); // target 300
    assert.equal(scroller.isAnimating(), true);
    assert.equal(vp.scrollLeft, 600);
    clock.step(16);
    assert.ok(vp.scrollLeft < 600 && vp.scrollLeft > 300);

    // Toggle reduced motion ON mid-flight -> immediately snaps to target and cancels rAF.
    mq.setMatches(true);
    assert.equal(vp.scrollLeft, 300, 'live reduced-motion toggle snaps mid-flight scroll to target');
    assert.equal(scroller.isAnimating(), false);
    assert.equal(clock.pendingCount(), 0);

    assert.equal(mq.listenerCount(), 1);
    scroller.dispose();
    assert.equal(mq.listenerCount(), 0, 'dispose detaches reduced-motion listener');
});

// ── Real tabs.js + tabstrip-scroll.js + reduced-motion.js integration ────────

function createTabStripIntegrationEnv({ adaptive = false, barWidth = 420, tabWidths = null, nativeAnimations = true, pageReduced = false } = {}) {
    const ctx = loadVm();
    const clock = createFrameClock(1000);
    ctx.requestAnimationFrame = clock.requestFrame;
    ctx.cancelAnimationFrame = clock.cancelFrame;
    ctx.performance = { now: clock.now };

    // Record ResizeObserver instances so tests can trigger real resize callbacks.
    const resizeObservers = [];
    ctx.ResizeObserver = class {
        constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this); }
        observe(el) { this.targets.push(el); }
        disconnect() { this.disconnected = true; }
        trigger() { this.cb(); }
    };

    // Mount real ZTermReducedMotion controller in the VM.
    const pageMq = makeMediaQuery(pageReduced);
    const rmController = createReducedMotionController({
        invoke: () => Promise.resolve({ animationsEnabled: nativeAnimations, remoteSession: !nativeAnimations }),
        on() {},
        removeListener() {},
        matchMedia: () => pageMq,
        win: null,
        doc: null,
    });
    ctx.ZTermReducedMotion = rmController;

    if (adaptive) ctx._settingsConfig.adaptiveTabWidth = true;

    const bar = ctx.document.getElementById('tabbar');
    bar._cw = barWidth;
    const addBtn = ctx.document.getElementById('btn-add-tab');
    addBtn.offsetWidth = 26;

    const widths = tabWidths || new Map([
        ['t1', 120], ['t2', 120], ['t3', 120], ['t4', 120],
        ['t5', 120], ['t6', 120], ['t7', 120], ['t8', 120],
    ]);

    const origCreate = ctx.document.createElement;
    ctx.document.createElement = (tag) => {
        const el = origCreate(tag);
        Object.defineProperty(el, 'offsetWidth', {
            configurable: true,
            get() {
                if (this._fixedOffsetWidth !== undefined) return this._fixedOffsetWidth;
                if (this.classList.contains('tab-scroll-btn')) return 24;
                if (!this.classList.contains('tab')) return 0;
                const pinned = parseFloat(this.style.width);
                if (Number.isFinite(pinned) && pinned > 0) return pinned;
                const raw = widths.get(this.getAttribute('data-tab')) ?? 110;
                const floor = bar.classList.contains('tabbar-adaptive') ? 72 : 110;
                return Math.min(240, Math.max(floor, raw));
            },
            set(v) { this._fixedOffsetWidth = v; },
        });
        return el;
    };

    // Build strip chrome & wire listeners through real TabManager methods.
    ctx.TabManager._ensureStripChrome();
    ctx.TabManager._wireStripInteraction(bar);

    for (const id of widths.keys()) wiredTab(ctx, id, 'b_' + id, null);
    ctx.TabManager.activeId = [...widths.keys()][0];
    ctx.TabManager.render();

    const vp = ctx.document.getElementById('tab-viewport');
    // Instrument vp.scrollLeft with Blink-like clamping and coalesced async
    // 'scroll' delivery so tabs.js's vp 'scroll' listener runs on every frame.
    let _vpScrollLeft = 0;
    Object.defineProperty(vp, 'scrollLeft', {
        configurable: true,
        get() { return _vpScrollLeft; },
        set(v) {
            const max = Math.max(0, (this.scrollWidth || 0) - (this.clientWidth || 0));
            const next = Math.max(0, Math.min(max, Number(v) || 0));
            const changed = next !== _vpScrollLeft;
            _vpScrollLeft = next;
            if (changed) clock.queueScroll(this);
        },
    });

    function syncViewportGeometry() {
        const tabEls = [...vp.querySelectorAll('.tab')];
        let x = 0;
        for (const el of tabEls) {
            el.offsetLeft = x;
            x += el.offsetWidth + 2;
        }
        const total = Math.max(0, x - 2);
        const arrows = bar.classList.contains('tabbar-overflow') ? 52 : 0;
        const avail = Math.max(0, (bar._cw || 0) - 48 - 26 - 2 - arrows);
        vp._cw = Math.min(total, avail);
        vp.scrollWidth = total;
        const max = Math.max(0, vp.scrollWidth - vp.clientWidth);
        if (_vpScrollLeft > max) {
            _vpScrollLeft = max;
            clock.queueScroll(vp);
        }
        ctx.TabManager._updateScrollArrows();
        return { tabEls, total, max };
    }
    syncViewportGeometry();
    clock.flushScrolls();

    return { ctx, clock, bar, vp, rmController, pageMq, resizeObservers, widths, syncViewportGeometry };
}

test('tabs.js wheel listener smoothly scrolls #tab-viewport, handles async scroll echoes and external scroll cancellation, updates arrows, and stops cleanly', async () => {
    const env = createTabStripIntegrationEnv({ nativeAnimations: true, pageReduced: true });
    // Authoritative native animationsEnabled=true overrides frozen page matchMedia=true.
    await env.rmController.start();
    assert.equal(env.rmController.query.matches, false);
    assert.equal(env.bar.classList.contains('tabbar-overflow'), true);

    const leftBtn = env.ctx.document.getElementById('tab-scroll-left');
    const rightBtn = env.ctx.document.getElementById('tab-scroll-right');
    assert.equal(leftBtn.classList.contains('disabled'), true, 'left arrow disabled at scrollLeft 0');
    assert.equal(rightBtn.classList.contains('disabled'), false, 'right arrow enabled in overflow');

    let prevented = 0;
    const fireWheel = (deltaY, deltaX = 0) => env.vp.dispatch('wheel', {
        deltaY, deltaX, deltaMode: 0, cancelable: true,
        preventDefault() { prevented += 1; },
    });

    fireWheel(100);
    fireWheel(100);
    assert.equal(prevented, 2, 'wheel events call preventDefault');
    assert.equal(env.vp.scrollLeft, 0, 'smooth wheel does not jump before first frame');
    assert.equal(env.ctx.TabManager._stripScroller.getTarget(), 200);
    assert.equal(env.clock.pendingCount(), 1);

    const scrollsBefore = env.clock.scrollDispatchCount();
    env.clock.step(16.67);
    assert.ok(env.vp.scrollLeft > 0 && env.vp.scrollLeft < 200, 'first frame steps smoothly');
    assert.equal(leftBtn.classList.contains('disabled'), false, 'left arrow enables live mid-scroll');
    // Flush Blink's async scroll event on env.vp (exercises tabs.js scroll listener -> handleScrollEvent).
    env.clock.flushScrolls();
    assert.ok(env.clock.scrollDispatchCount() > scrollsBefore, 'tabs.js scroll listener received async scroll echo');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true, 'own-write async scroll echo keeps glide alive');

    env.clock.drain(16.67, 100);
    assert.equal(env.vp.scrollLeft, 200, 'settles at exact accumulated target');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false);
    assert.equal(env.clock.pendingCount(), 0, 'zero idle rAF after wheel settle');

    // External scroll + tabs.js 'scroll' event cancels active glide cleanly.
    fireWheel(200); // 200 -> 400
    env.clock.step(16.67);
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    env.vp.scrollLeft = 80; // external jump queues 'scroll' on env.vp
    env.clock.flushScrolls();
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'tabs.js scroll listener cancels glide on external scroll');
    assert.equal(env.vp.scrollLeft, 80, 'external position preserved');
    assert.equal(env.clock.pendingCount(), 0);

    // Scroll all the way to right edge and verify clamping + right arrow disabled.
    const maxScroll = env.vp.scrollWidth - env.vp.clientWidth;
    fireWheel(maxScroll + 500);
    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, maxScroll, 'clamped to maxScroll');
    assert.equal(rightBtn.classList.contains('disabled'), true, 'right arrow disabled at right edge');
    assert.equal(env.clock.pendingCount(), 0);
});

test('tabs.js respects native ZTermReducedMotion AND _settingsConfig.animations === false (initial and mid-flight)', async () => {
    const env = createTabStripIntegrationEnv({ nativeAnimations: false, pageReduced: false });
    await env.rmController.start();
    assert.equal(env.rmController.query.matches, true, 'native animationsEnabled=false sets reduced motion');

    env.vp.dispatch('wheel', { deltaY: 150, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    assert.equal(env.vp.scrollLeft, 150, 'native reduced motion scrolls immediately');
    assert.equal(env.clock.pendingCount(), 0, 'zero rAF scheduled under native reduced motion');

    // In-app _settingsConfig.animations === false while native animations are ON.
    const env2 = createTabStripIntegrationEnv({ nativeAnimations: true, pageReduced: false });
    await env2.rmController.start();
    env2.ctx._settingsConfig.animations = false;
    env2.vp.dispatch('wheel', { deltaY: 140, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    assert.equal(env2.vp.scrollLeft, 140, 'in-app animations=false scrolls immediately');
    assert.equal(env2.clock.pendingCount(), 0, 'zero rAF scheduled when animations setting is off');

    // Flipping _settingsConfig.animations = false MID-FLIGHT snaps to target on next step().
    env2.ctx._settingsConfig.animations = true;
    env2.vp.dispatch('wheel', { deltaY: 200, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    env2.clock.step(16.67);
    assert.equal(env2.ctx.TabManager._stripScroller.isAnimating(), true);
    assert.ok(env2.vp.scrollLeft > 140 && env2.vp.scrollLeft < 340);
    env2.ctx._settingsConfig.animations = false;
    env2.clock.step(16.67);
    assert.equal(env2.vp.scrollLeft, 340, 'mid-flight animations=false snaps immediately to target on next step');
    assert.equal(env2.ctx.TabManager._stripScroller.isAnimating(), false);
    assert.equal(env2.clock.pendingCount(), 0);
});

test('tabs.js _nudgeTabStrip moves immediately on first lead step (E2E contract), works in both directions, and glides smoothly', async () => {
    const env = createTabStripIntegrationEnv({ nativeAnimations: true });
    await env.rmController.start();

    const before = env.vp.scrollLeft;
    env.ctx.TabManager._nudgeTabStrip(1);
    const afterImmediate = env.vp.scrollLeft;
    assert.ok(afterImmediate > before, 'immediate lead step moves scrollLeft synchronously (e2e-check contract)');
    assert.ok(afterImmediate < 50, 'does not teleport full 50px in one step when animations are enabled');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    assert.equal(env.ctx.TabManager._stripScroller.getTarget(), 50);

    // Repeating nudge while held accumulates onto target cleanly.
    env.clock.step(16.67);
    env.ctx.TabManager._nudgeTabStrip(1);
    assert.equal(env.ctx.TabManager._stripScroller.getTarget(), 100);

    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, 100);
    assert.equal(env.clock.pendingCount(), 0);

    // Leftward nudge (dir = -1) moves synchronously left and glides smoothly to 50.
    env.ctx.TabManager._nudgeTabStrip(-1);
    assert.ok(env.vp.scrollLeft < 100 && env.vp.scrollLeft > 50, 'leftward nudge lead step moves synchronously');
    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, 50);
    assert.equal(env.clock.pendingCount(), 0);
});

test('tabs.js _scrollTabIntoView reveals off-screen tabs smoothly (default + adaptive #45), respects reduced motion, cancels stale wheel drift, and yields to user wheel', async () => {
    const widths = new Map([['t1', 72], ['t2', 240], ['t3', 85], ['t4', 90], ['t5', 180], ['t6', 160]]);
    const env = createTabStripIntegrationEnv({ adaptive: true, barWidth: 460, tabWidths: widths, nativeAnimations: true });
    await env.rmController.start();

    const tabEls = [...env.vp.querySelectorAll('.tab')];
    const t6El = tabEls.find(el => el.getAttribute('data-tab') === 't6');
    const expectedDest = t6El.offsetLeft + t6El.offsetWidth - env.vp.clientWidth;
    assert.ok(expectedDest > 100, 't6 starts off-screen to the right');

    // User wheel (_scrollTabStripBy) cancels a pending _scrollIntoViewRaf so manual scroll wins.
    env.ctx.TabManager._scrollTabIntoView('t6');
    assert.ok(env.ctx.TabManager._scrollIntoViewRaf !== 0, 'reveal rAF queued');
    env.vp.dispatch('wheel', { deltaY: 80, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    assert.equal(env.ctx.TabManager._scrollIntoViewRaf, 0, 'user wheel cancels pending _scrollIntoViewRaf');
    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, 80, 'wheel target won instead of superseded reveal');
    env.vp.scrollLeft = 0;
    env.clock.flushScrolls();

    // Rapid switchTo supersedes earlier pending reveal rAF cleanly.
    env.ctx.TabManager._scrollTabIntoView('t5');
    env.ctx.TabManager._scrollTabIntoView('t6');
    assert.equal(env.clock.pendingCount(), 1, 'superseded reveal rAF was cancelled');

    // First frame runs the reveal rAF and starts smooth scroll toward t6.
    env.clock.step(16.67);
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    assert.equal(env.ctx.TabManager._stripScroller.getTarget(), expectedDest);
    assert.equal(env.vp.scrollLeft, 0, 'smooth reveal glides across frames');

    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, expectedDest, 't6 revealed cleanly');
    assert.equal(env.clock.pendingCount(), 0);

    // Activating an already-visible tab mid-wheel-scroll cancels the stale wheel drift.
    env.vp.dispatch('wheel', { deltaY: -300, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    env.clock.step(16.67);
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    const posWhenClicked = env.vp.scrollLeft;
    const visibleTab = tabEls.find(el => el.offsetLeft >= posWhenClicked + 10 && (el.offsetLeft + el.offsetWidth) <= posWhenClicked + env.vp.clientWidth - 10);
    assert.ok(visibleTab, 'found a tab comfortably inside current viewport');
    env.ctx.TabManager._scrollTabIntoView(visibleTab.getAttribute('data-tab'));
    env.clock.step(16.67);
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'active visible tab stops stale wheel drift');
    assert.equal(env.clock.pendingCount(), 0);

    // Reduced motion: _scrollTabIntoView lands immediately on the reveal frame.
    env.ctx._settingsConfig.animations = false;
    env.ctx.TabManager._scrollTabIntoView('t1');
    env.clock.step(16.67);
    assert.equal(env.vp.scrollLeft, 0, 'reduced motion reveals t1 immediately');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false);
    assert.equal(env.clock.pendingCount(), 0);

    // Default equal-width overflow mode also reveals smoothly via _scrollTabIntoView.
    const eqEnv = createTabStripIntegrationEnv({ adaptive: false, barWidth: 420, nativeAnimations: true });
    await eqEnv.rmController.start();
    const eqTabs = [...eqEnv.vp.querySelectorAll('.tab')];
    const lastEq = eqTabs[eqTabs.length - 1];
    const lastEqDest = lastEq.offsetLeft + lastEq.offsetWidth - eqEnv.vp.clientWidth;
    assert.ok(lastEqDest > 100);
    eqEnv.ctx.TabManager._scrollTabIntoView(lastEq.getAttribute('data-tab'));
    eqEnv.clock.step(16.67);
    assert.equal(eqEnv.ctx.TabManager._stripScroller.isAnimating(), true);
    assert.equal(eqEnv.ctx.TabManager._stripScroller.getTarget(), lastEqDest);
    eqEnv.clock.drain(16.67, 120);
    assert.equal(eqEnv.vp.scrollLeft, lastEqDest);
    assert.equal(eqEnv.clock.pendingCount(), 0);
});

test('tabs.js cancels or syncs smooth scroll across drag, rename, resize, overflow exit, background render, tab reorder, close, and create', async () => {
    const env = createTabStripIntegrationEnv({ nativeAnimations: true });
    await env.rmController.start();

    const startWheel = (delta = 250) => {
        env.vp.dispatch('wheel', { deltaY: delta, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
        env.clock.step(16.67);
        assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    };

    // 1. Background status render (same tab set/order, still overflow) preserves active smooth glide!
    startWheel(300);
    const targetBeforeRender = env.ctx.TabManager._stripScroller.getTarget();
    env.ctx.TabManager.render();
    env.syncViewportGeometry();
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true, 'background status render keeps smooth glide alive');
    assert.equal(env.ctx.TabManager._stripScroller.getTarget(), targetBeforeRender);
    env.clock.drain(16.67, 120);
    assert.equal(env.vp.scrollLeft, targetBeforeRender);

    // 2. Pointerdown / drag start on a tab cancels in-flight scroll immediately.
    startWheel(-200);
    const t2El = env.vp.querySelector('.tab[data-tab="t2"]');
    env.ctx.TabManager._onTabPointerDown({
        button: 0, clientX: 50, clientY: 10, currentTarget: t2El,
        target: t2El, preventDefault() {},
    }, 't2');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'tab grab/drag cancels active scroll');
    assert.equal(env.clock.pendingCount(), 0);

    // 3. F2 / double-click startRenameTab cancels active smooth scroll cleanly.
    startWheel(200);
    const t2Name = env.ctx.document.createElement('span');
    t2Name.className = 'tab-name';
    t2Name.replaceWith = (node) => { node.select = node.select || (() => {}); t2El.appendChild(node); };
    t2El.appendChild(t2Name);
    const origQS = env.ctx.document.querySelector;
    const origCreateForRename = env.ctx.document.createElement;
    env.ctx.document.createElement = (tag) => {
        const el = origCreateForRename(tag);
        if (!el.select) el.select = () => {};
        return el;
    };
    env.ctx.document.querySelector = (sel) => {
        const m = /^(\.tab\[data-tab="[^"]+"\]) (\.tab-name)$/.exec(sel);
        if (m) { const t = origQS(m[1]); return t ? t.querySelector(m[2]) : null; }
        return origQS(sel);
    };
    env.ctx.TabManager.startRenameTab('t2');
    env.ctx.document.querySelector = origQS;
    env.ctx.document.createElement = origCreateForRename;
    assert.equal(env.ctx.TabManager._renamingTabId, 't2', 'startRenameTab entered rename mode');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'startRenameTab cancels active scroll');
    assert.equal(env.clock.pendingCount(), 0);
    env.ctx.TabManager._renamingTabId = null;

    // 4. ResizeObserver cancels active smooth scroll cleanly.
    startWheel(200);
    assert.ok(env.resizeObservers.length >= 1);
    env.resizeObservers[0].trigger();
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'resize cancels active scroll');
    assert.equal(env.clock.pendingCount(), 0);

    // 5. Tab reorder (_onTabDrop) cancels active smooth scroll cleanly.
    startWheel(200);
    env.ctx.TabManager._dragTab = { sourceTabId: 't1', targetTabId: null, side: null, targetPaneId: null };
    env.ctx.TabManager._onTabDrop({ clientX: 0, preventDefault() {}, stopPropagation() {} }, 't3');
    env.syncViewportGeometry();
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'tab reorder cancels active scroll');
    assert.equal(env.clock.pendingCount(), 0);

    // 6. closeTab cancels active smooth scroll immediately.
    startWheel(200);
    env.ctx.TabManager.closeTab('t8');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'closeTab cancels active scroll');
    env.ctx.__tq.advance(300);
    env.syncViewportGeometry();

    // 7. createTab cancels stale wheel scroll yet still reveals the new tab on the reveal frame.
    env.vp.scrollLeft = 0;
    env.clock.flushScrolls();
    env.ctx.TabManager._stripScroller.cancel();
    env.vp.dispatch('wheel', { deltaY: 150, deltaX: 0, deltaMode: 0, cancelable: true, preventDefault() {} });
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), true);
    const newId = env.ctx.TabManager.createTab({ name: 'new-tab', type: 'local' });
    env.widths.set(newId, 120);
    env.syncViewportGeometry();
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false, 'stale wheel cancelled by structural render');
    assert.ok(env.ctx.TabManager._scrollIntoViewRaf !== 0, 'new-tab reveal rAF survived createTab render');
    env.clock.step(16.67);
    env.clock.drain(16.67, 120);
    const newEl = env.vp.querySelector(`.tab[data-tab="${newId}"]`);
    assert.ok(newEl.offsetLeft + newEl.offsetWidth <= env.vp.scrollLeft + env.vp.clientWidth + 1,
        'newly created tab smoothly scrolled into view');
    assert.equal(env.clock.pendingCount(), 0);

    // 8. Exiting overflow cancels active scroll and resets scrollLeft to 0.
    startWheel(-150);
    env.bar._cw = 2400; // plenty of room -> sparse
    env.ctx.TabManager._relayout(true);
    assert.equal(env.bar.classList.contains('tabbar-overflow'), false);
    assert.equal(env.vp.scrollLeft, 0, 'exiting overflow resets scrollLeft to 0');
    assert.equal(env.ctx.TabManager._stripScroller.isAnimating(), false);
    assert.equal(env.clock.pendingCount(), 0);
});

// ── HTML & CSS contracts ────────────────────────────────────────────────────

test('renderer.html loads tabstrip-scroll.js after reduced-motion.js and before tabs.js; app.css avoids CSS scroll-behavior: smooth on #tab-viewport', () => {
    const html = read('src/renderer.html');
    const rmIdx = html.indexOf('<script src="renderer/reduced-motion.js"></script>');
    const scrollIdx = html.indexOf('<script src="renderer/tabstrip-scroll.js"></script>');
    const tabsIdx = html.indexOf('<script src="renderer/tabs.js"></script>');
    assert.ok(rmIdx > 0 && scrollIdx > rmIdx && tabsIdx > scrollIdx,
        'script order: reduced-motion.js -> tabstrip-scroll.js -> tabs.js');

    const css = read('src/renderer/app.css');
    const vpRule = css.match(/#tab-viewport\s*\{([^}]*)\}/);
    assert.ok(vpRule, '#tab-viewport rule exists in app.css');
    assert.ok(!/scroll-behavior\s*:\s*smooth/i.test(vpRule[1]),
        '#tab-viewport must not set CSS scroll-behavior: smooth (conflicts with JS rAF stepping)');
});
