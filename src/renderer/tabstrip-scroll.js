// ZTerm - smooth horizontal scroll controller for the tab strip viewport.
// Dual-export (browser global + CommonJS) so unit tests can drive exact frame
// timings, wheel accumulation, clamping, external cancellation, and reduced-
// motion fallback directly without a browser.
//
// Why JS rAF smoothing instead of CSS `scroll-behavior: smooth`:
// Repeated `scrollLeft += delta` with CSS smooth scrolling drops or restarts
// browser-managed transitions across consecutive wheel ticks and offers no
// deterministic settle or manual-scroll sync. A single rAF exponential ease-out
// loop accumulates rapid wheel deltas onto one clamped target, stays frame-rate
// independent across refresh rates, stops cleanly on settle (zero idle rAF),
// and falls back to immediate writes when reduced motion is active.
(function (root) {
    'use strict';

    const TAB_STRIP_SCROLL_TAU_MS = 55;
    const TAB_STRIP_SCROLL_EPSILON = 0.5;
    const TAB_STRIP_SCROLL_MAX_DT_MS = 50;
    const TAB_STRIP_SCROLL_DEFAULT_FRAME_MS = 16.67;
    const TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE = 0.5;
    const TAB_STRIP_SCROLL_LINE_PX = 40;
    const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

    function normalizeTabStripWheelDelta(event, viewport) {
        if (!event) return 0;
        const dx = Number(event.deltaX) || 0;
        const dy = Number(event.deltaY) || 0;
        const raw = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
        if (!Number.isFinite(raw) || raw === 0) return 0;
        const mode = event.deltaMode || 0;
        if (mode === 1) return raw * TAB_STRIP_SCROLL_LINE_PX;
        if (mode === 2) {
            const page = Number(viewport && viewport.clientWidth);
            return raw * (Number.isFinite(page) && page > 0 ? page : 200);
        }
        return raw;
    }

    function isTabStripReducedMotion(reducedMotionQuery) {
        if (reducedMotionQuery) {
            try { return reducedMotionQuery.matches === true; } catch (e) { return false; }
        }
        if (typeof root.ZTermReducedMotion !== 'undefined' && root.ZTermReducedMotion && root.ZTermReducedMotion.query) {
            try { return root.ZTermReducedMotion.query.matches === true; } catch (e) { return false; }
        }
        if (typeof root.matchMedia === 'function') {
            try { return root.matchMedia(REDUCED_MOTION_QUERY)?.matches === true; } catch (e) { return false; }
        }
        return false;
    }

    function createTabStripScroller(viewport, options) {
        const opts = options || {};
        const tauMs = Number.isFinite(opts.tauMs) && opts.tauMs > 0
            ? opts.tauMs
            : TAB_STRIP_SCROLL_TAU_MS;
        const epsilon = Number.isFinite(opts.epsilon) && opts.epsilon > 0
            ? opts.epsilon
            : TAB_STRIP_SCROLL_EPSILON;

        const getRaf = () => (typeof opts.requestFrame === 'function'
            ? opts.requestFrame
            : (typeof root.requestAnimationFrame === 'function' ? (cb) => root.requestAnimationFrame(cb) : null));
        const getCancelRaf = () => (typeof opts.cancelFrame === 'function'
            ? opts.cancelFrame
            : (typeof root.cancelAnimationFrame === 'function' ? (id) => root.cancelAnimationFrame(id) : null));
        const getNow = () => (typeof opts.now === 'function'
            ? opts.now()
            : (root.performance && typeof root.performance.now === 'function' ? root.performance.now() : Date.now()));

        const isReduced = () => {
            if (typeof opts.isReducedMotion === 'function') {
                try { return opts.isReducedMotion() === true; } catch (e) { return false; }
            }
            return isTabStripReducedMotion(opts.reducedMotionQuery);
        };

        let active = false;
        let hasRaf = false;
        let rafId = 0;
        let current = 0;
        let target = 0;
        let lastWritten = null;
        let startedAt = null;
        let lastFrameAt = null;
        let inOwnWrite = false;
        let disposed = false;

        function maxScroll() {
            if (!viewport) return 0;
            const sw = Number(viewport.scrollWidth) || 0;
            const cw = Number(viewport.clientWidth) || 0;
            return Math.max(0, sw - cw);
        }

        function readScrollLeft() {
            const v = Number(viewport && viewport.scrollLeft);
            return Number.isFinite(v) ? v : 0;
        }

        function clampScroll(value) {
            const max = maxScroll();
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) return 0;
            if (n >= max) return max;
            return n;
        }

        function isShrinkClamped(observed, max) {
            if (!active || lastWritten === null) return false;
            if (!(lastWritten > max)) return false;
            return observed >= Math.max(0, max - 1) && observed <= lastWritten;
        }

        function hasExternalDrift() {
            if (!active || lastWritten === null) return false;
            const observed = readScrollLeft();
            const max = maxScroll();
            if (isShrinkClamped(observed, max)) return false;
            if (Math.abs(observed - lastWritten) > TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE) return true;
            if (observed === 0 && lastWritten > 0) return true;
            return false;
        }

        function syncShrinkClamp(observed, max) {
            lastWritten = observed;
            current = Math.min(current, observed);
            target = Math.min(clampScroll(target), observed);
            if (max <= 0 || Math.abs(target - current) <= epsilon) {
                settleAt(target);
                return true;
            }
            return false;
        }

        // Reconcile the live viewport offset while an animation is active.
        // Returns true if the animation stopped (settled on shrink-clamp or
        // cancelled on external/manual scroll).
        function reconcileActivePosition() {
            if (!active) return false;
            const observed = readScrollLeft();
            const max = maxScroll();
            if (isShrinkClamped(observed, max)) {
                syncShrinkClamp(observed, max);
                return !active;
            }
            if (hasExternalDrift()) {
                stopAndSync();
                return true;
            }
            return false;
        }

        function writeScrollLeft(value) {
            const clamped = clampScroll(value);
            inOwnWrite = true;
            try {
                viewport.scrollLeft = clamped;
                lastWritten = readScrollLeft();
            } finally {
                inOwnWrite = false;
            }
            if (typeof opts.onUpdate === 'function') opts.onUpdate();
            return lastWritten;
        }

        function cancelPendingRaf() {
            if (!hasRaf) return;
            const id = rafId;
            hasRaf = false;
            rafId = 0;
            const cancel = getCancelRaf();
            if (cancel) {
                try { cancel(id); } catch (e) {}
            }
        }

        function stopAndSync() {
            cancelPendingRaf();
            active = false;
            startedAt = null;
            lastFrameAt = null;
            const pos = readScrollLeft();
            current = pos;
            target = pos;
            lastWritten = null;
        }

        function settleAt(dest) {
            cancelPendingRaf();
            active = false;
            startedAt = null;
            lastFrameAt = null;
            const applied = writeScrollLeft(dest);
            current = applied;
            target = applied;
            lastWritten = null;
        }

        function scheduleFrame() {
            if (disposed || !active || hasRaf) return;
            const raf = getRaf();
            if (!raf) {
                settleAt(target);
                return;
            }
            let syncInvoke = true;
            hasRaf = true;
            const id = raf((ts) => {
                hasRaf = false;
                rafId = 0;
                if (syncInvoke) {
                    // Synchronous rAF stub (e.g., Node VM harness): settle
                    // immediately instead of recursing synchronously.
                    syncInvoke = false;
                    if (!disposed && active) settleAt(target);
                    return;
                }
                step(ts);
            });
            syncInvoke = false;
            if (hasRaf) rafId = id;
        }

        function step(ts) {
            if (disposed || !active) return;

            if (reconcileActivePosition()) return;

            const max = maxScroll();
            target = clampScroll(target);
            current = clampScroll(current);

            if (isReduced()) {
                settleAt(target);
                return;
            }

            if (max <= 0) {
                settleAt(0);
                return;
            }

            const hasTs = typeof ts === 'number' && Number.isFinite(ts);
            const frameNow = hasTs ? ts : getNow();
            let dt;
            if (lastFrameAt === null) {
                if (startedAt !== null) {
                    const sinceStart = frameNow - startedAt;
                    dt = (sinceStart >= 1 && sinceStart <= TAB_STRIP_SCROLL_MAX_DT_MS)
                        ? sinceStart
                        : TAB_STRIP_SCROLL_DEFAULT_FRAME_MS;
                } else {
                    dt = TAB_STRIP_SCROLL_DEFAULT_FRAME_MS;
                }
                lastFrameAt = frameNow;
            } else {
                const rawDt = frameNow - lastFrameAt;
                dt = rawDt > 0
                    ? Math.min(rawDt, TAB_STRIP_SCROLL_MAX_DT_MS)
                    : TAB_STRIP_SCROLL_DEFAULT_FRAME_MS;
                lastFrameAt = Math.max(lastFrameAt, frameNow);
            }

            const remaining = target - current;
            if (Math.abs(remaining) <= epsilon) {
                settleAt(target);
                return;
            }

            const alpha = 1 - Math.exp(-dt / tauMs);
            current = clampScroll(current + remaining * alpha);

            if (Math.abs(target - current) <= epsilon) {
                settleAt(target);
                return;
            }

            writeScrollLeft(current);
            scheduleFrame();
        }

        function scrollTo(dest, scrollOpts) {
            if (disposed || !viewport) return;
            if (dest === null || dest === undefined) return;
            const destNum = Number(dest);
            if (!Number.isFinite(destNum)) return;

            if (active) reconcileActivePosition();

            const max = maxScroll();
            const clamped = clampScroll(destNum);
            const startPos = active ? current : readScrollLeft();

            if (isReduced() || max <= 0 || Math.abs(clamped - startPos) <= epsilon) {
                if (active || Math.abs(clamped - readScrollLeft()) > 0) {
                    settleAt(clamped);
                } else {
                    stopAndSync();
                }
                return;
            }

            const wasActive = active;
            current = startPos;
            target = clamped;
            active = true;

            if (!wasActive) {
                startedAt = getNow();
                lastFrameAt = null;
            }

            if (scrollOpts && scrollOpts.immediateLead && (!wasActive || lastFrameAt === null)) {
                const rem = target - current;
                const lead = Math.sign(rem) * Math.min(Math.abs(rem), Math.max(1, Math.abs(rem) * 0.12));
                current = clampScroll(current + lead);
                if (Math.abs(target - current) <= epsilon) {
                    settleAt(target);
                    return;
                }
                writeScrollLeft(current);
            } else if (!wasActive) {
                lastWritten = readScrollLeft();
            }

            scheduleFrame();
        }

        function scrollBy(delta, scrollOpts) {
            if (disposed || !viewport) return;
            const d = Number(delta);
            if (!Number.isFinite(d) || d === 0) return;

            if (active) reconcileActivePosition();

            const base = active ? target : readScrollLeft();
            scrollTo(base + d, scrollOpts);
        }

        function handleScrollEvent() {
            if (disposed || inOwnWrite || !active) return;
            reconcileActivePosition();
        }

        function reclamp() {
            if (disposed || !viewport) return;
            const max = maxScroll();
            if (!active) {
                const pos = readScrollLeft();
                if (pos > max) writeScrollLeft(max);
                const synced = readScrollLeft();
                current = synced;
                target = synced;
                lastWritten = null;
                return;
            }
            if (reconcileActivePosition()) return;
            target = clampScroll(target);
            current = clampScroll(current);
            lastWritten = readScrollLeft();
            if (max <= 0 || Math.abs(target - current) <= epsilon) {
                settleAt(target);
            }
        }

        function restoreScrollLeft(value, restoreOpts) {
            if (disposed || !viewport) return;
            const rawValue = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
            const max = maxScroll();
            const clampedValue = clampScroll(rawValue);
            const shrinkClamped = isShrinkClamped(rawValue, max);
            const drifted = active && lastWritten !== null && !shrinkClamped && (
                Math.abs(rawValue - lastWritten) > TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE
                || (rawValue === 0 && lastWritten > 0)
            );
            const shouldCancel = !!(restoreOpts && restoreOpts.cancel) || drifted;
            if (shouldCancel) {
                cancelPendingRaf();
                active = false;
                startedAt = null;
                lastFrameAt = null;
            }
            const applied = writeScrollLeft(clampedValue);
            if (shouldCancel || !active) {
                current = applied;
                target = applied;
                lastWritten = null;
                return;
            }
            if (shrinkClamped) {
                current = Math.min(current, applied);
                target = Math.min(clampScroll(target), applied);
            } else {
                target = clampScroll(target);
                current = clampScroll(current);
            }
            if (max <= 0 || Math.abs(target - current) <= epsilon) {
                settleAt(target);
            }
        }

        const motionQuery = opts.reducedMotionQuery
            || (typeof root.ZTermReducedMotion !== 'undefined' && root.ZTermReducedMotion && root.ZTermReducedMotion.query)
            || null;
        const onMotionChange = () => {
            if (!disposed && active && isReduced()) {
                settleAt(target);
            }
        };
        if (motionQuery && typeof motionQuery.addEventListener === 'function') {
            try { motionQuery.addEventListener('change', onMotionChange); } catch (e) {}
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            cancelPendingRaf();
            active = false;
            startedAt = null;
            lastFrameAt = null;
            lastWritten = null;
            if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
                try { motionQuery.removeEventListener('change', onMotionChange); } catch (e) {}
            }
        }

        return {
            get viewport() { return viewport; },
            scrollBy,
            scrollTo,
            cancel: stopAndSync,
            reclamp,
            restoreScrollLeft,
            handleScrollEvent,
            isAnimating: () => active,
            getTarget: () => (active ? target : readScrollLeft()),
            dispose,
        };
    }

    root.TAB_STRIP_SCROLL_TAU_MS = TAB_STRIP_SCROLL_TAU_MS;
    root.TAB_STRIP_SCROLL_EPSILON = TAB_STRIP_SCROLL_EPSILON;
    root.TAB_STRIP_SCROLL_MAX_DT_MS = TAB_STRIP_SCROLL_MAX_DT_MS;
    root.TAB_STRIP_SCROLL_DEFAULT_FRAME_MS = TAB_STRIP_SCROLL_DEFAULT_FRAME_MS;
    root.TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE = TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE;
    root.normalizeTabStripWheelDelta = normalizeTabStripWheelDelta;
    root.isTabStripReducedMotion = isTabStripReducedMotion;
    root.createTabStripScroller = createTabStripScroller;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            TAB_STRIP_SCROLL_TAU_MS,
            TAB_STRIP_SCROLL_EPSILON,
            TAB_STRIP_SCROLL_MAX_DT_MS,
            TAB_STRIP_SCROLL_DEFAULT_FRAME_MS,
            TAB_STRIP_SCROLL_EXTERNAL_TOLERANCE,
            normalizeTabStripWheelDelta,
            isTabStripReducedMotion,
            createTabStripScroller,
        };
    }
}(typeof globalThis !== 'undefined' ? globalThis : this));
