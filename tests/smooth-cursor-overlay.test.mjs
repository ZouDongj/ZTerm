import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    SmoothCursorMotion,
    _smoothEaseOutCubic,
    _clampSpringVelocity,
    _springOmega,
    _springHardCapMs,
} = require('../src/renderer/smooth-cursor-overlay.js');

test('easeOutCubic starts at zero and ends at one', () => {
    assert.equal(_smoothEaseOutCubic(0), 0);
    assert.equal(_smoothEaseOutCubic(1), 1);
    assert.ok(_smoothEaseOutCubic(0.5) > 0.5);
});

test('first target is positioned immediately with zero velocity', () => {
    const motion = new SmoothCursorMotion({ now: () => 0 });
    assert.deepEqual(motion.setTarget(2, 3, 0), { x: 2, y: 3 });
    assert.equal(motion.animating, false);
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
});

test('adjacent movement interpolates monotonically, reaches ~98.3% at 90ms, and settles cleanly', () => {
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(1, 0, 0);
    let prev = 0;
    for (let t = 7; t <= 160; t += 7) {
        const p = motion.tick(t);
        assert.ok(p.x >= prev, `monotonic progress at t=${t}: ${p.x} >= ${prev}`);
        assert.ok(p.x <= 1, `zero overshoot at t=${t}: ${p.x} <= 1`);
        prev = p.x;
    }
    const motion2 = new SmoothCursorMotion({ duration: 90 });
    motion2.reposition(0, 0, 0);
    motion2.setTarget(1, 0, 0);
    const mid = motion2.tick(45);
    assert.ok(mid.x > 0.5 && mid.x < 1, `midpoint progress ${mid.x}`);
    const at90 = motion2.tick(90);
    assert.ok(Math.abs(at90.x - (1 - 7 * Math.exp(-6))) < 1e-6, 'exact critically damped ~98.26% at durationMs');
    const settled = motion2.tick(110);
    assert.deepEqual(settled, { x: 1, y: 0 });
    assert.equal(motion2.animating, false);
    assert.deepEqual(motion2.velocity, { x: 0, y: 0 });
});

test('large cursor jumps are immediate and reset velocity to zero', () => {
    const motion = new SmoothCursorMotion({ duration: 90, jumpDistance: 8 });
    motion.reposition(0, 0, 0);
    motion.setTarget(4, 0, 0);
    motion.tick(20);
    assert.ok(motion.vx > 0, 'in-flight velocity is live');
    assert.deepEqual(motion.setTarget(15, 0, 20), { x: 15, y: 0 });
    assert.equal(motion.animating, false);
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
});

test('new target carries live C1 velocity on key repeat without velocity spikes or overshoot', () => {
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(1, 0, 0);
    const before = { ...motion.tick(30) };
    const vxBefore = motion.vx;
    assert.ok(vxBefore > 0, 'live velocity before retarget');
    motion.setTarget(2, 0, 30);
    assert.deepEqual(motion.from, before);
    // Remaining distance > 1 cell and vxBefore < omega * |e0|: exact C1 continuity.
    assert.ok(Math.abs(motion.vx - vxBefore) < 1e-9, 'C1 velocity preserved across retarget');
    // Sample finely through settle: strictly monotonic, 0.000% overshoot past x=2.
    let prevX = before.x;
    for (let t = 31; t <= 280; t += 1) {
        const p = motion.tick(t);
        assert.ok(p.x >= prevX - 1e-12, `no backward step at t=${t}`);
        assert.ok(p.x <= 2 + 1e-12, `zero overshoot past target at t=${t}: ${p.x}`);
        prevX = p.x;
    }
    assert.deepEqual(motion.position, { x: 2, y: 0 });
    assert.equal(motion.animating, false);
});

test('no-overshoot velocity clamp prevents overshoot when retargeting close ahead or on an aligned axis', () => {
    const omega = _springOmega(90);
    // Moving fast rightward (vx = +100 c/s) toward x=5, then retargeting to a
    // target just 0.2 cells ahead of current position: clamp must cap |v0| <= omega * 0.2.
    const clamped = _clampSpringVelocity(-0.2, 100, omega);
    assert.ok(Math.abs(clamped - omega * 0.2) < 1e-9);
    // Aligned orthogonal axis (e0 === 0) must zero velocity so axis never departs from target.
    assert.equal(_clampSpringVelocity(0, 42, omega), 0);

    // End-to-end verification: fast slide 0 -> 8, retarget at t=15ms to a closer
    // cell slightly ahead of current visual position — never crosses the new target.
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(8, 0, 0);
    const p15 = { ...motion.tick(15) };
    const closeTarget = Math.ceil(p15.x);
    assert.ok(motion.vx > omega * (closeTarget - p15.x), 'velocity exceeds un-clamped overshoot threshold');
    motion.setTarget(closeTarget, 0, 15);
    assert.ok(motion.vx <= omega * (closeTarget - p15.x) + 1e-9, 'velocity clamped to no-overshoot bound');
    for (let t = 16; t <= 280; t += 1) {
        const p = motion.tick(t);
        assert.ok(p.x <= closeTarget + 1e-12, `zero overshoot at t=${t}: ${p.x} <= ${closeTarget}`);
    }
    assert.equal(motion.animating, false);
    assert.deepEqual(motion.position, { x: closeTarget, y: 0 });
});

test('reposition, snap, reduced-motion duration=0, and hard cap reset velocity cleanly', () => {
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(3, 0, 0);
    motion.tick(20);
    assert.ok(motion.vx > 0);

    motion.reposition(5, 6, 20);
    assert.deepEqual(motion.position, { x: 5, y: 6 });
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
    assert.deepEqual(motion.tick(80), { x: 5, y: 6 });
    assert.equal(motion.animating, false);

    motion.setTarget(7, 6, 80);
    motion.tick(95);
    assert.ok(motion.vx > 0);
    motion.snap(2, 1, 95);
    assert.deepEqual(motion.position, { x: 2, y: 1 });
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
    assert.equal(motion.animating, false);

    // Reduced motion (duration = 0) snaps immediately with zero velocity.
    motion.setTarget(5, 1, 100);
    motion.tick(115);
    assert.ok(motion.vx > 0);
    motion.duration = 0;
    motion.tick(120);
    assert.deepEqual(motion.position, { x: 5, y: 1 });
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
    assert.equal(motion.animating, false);

    // Hard cap settles even for very large duration/distance combinations.
    const capMotion = new SmoothCursorMotion({ duration: 120, jumpDistance: 100 });
    capMotion.reposition(0, 0, 0);
    capMotion.setTarget(50, 0, 0);
    const cap = _springHardCapMs(120);
    assert.equal(cap, 300);
    assert.deepEqual(capMotion.tick(cap), { x: 50, y: 0 });
    assert.equal(capMotion.animating, false);
    assert.deepEqual(capMotion.velocity, { x: 0, y: 0 });
});

test('disposed motion no longer changes', () => {
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(1, 0, 0);
    motion.dispose();
    assert.deepEqual(motion.tick(45), { x: 0, y: 0 });
    assert.deepEqual(motion.setTarget(2, 0, 45), { x: 0, y: 0 });
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });
});

test('invalid coordinates are normalized safely', () => {
    const motion = new SmoothCursorMotion();
    assert.deepEqual(motion.setTarget('bad', Infinity, 0), { x: 0, y: 0 });
    motion.setTarget(1, 2, 0);
    assert.deepEqual(motion.tick(250), { x: 1, y: 2 });
    assert.equal(motion.animating, false);
});

test('retired canvas SmoothCursorOverlay dead code is removed while SmoothCursorMotion stays exported', () => {
    const mod = require('../src/renderer/smooth-cursor-overlay.js');
    assert.equal(typeof mod.SmoothCursorMotion, 'function');
    assert.equal('SmoothCursorOverlay' in mod, false, 'dead canvas overlay class must stay removed');
    const html = require('node:fs').readFileSync(
        new URL('../src/renderer.html', import.meta.url), 'utf8');
    assert.equal(html.includes('smooth-cursor-overlay.css'), false, 'dead overlay stylesheet link removed');
});
