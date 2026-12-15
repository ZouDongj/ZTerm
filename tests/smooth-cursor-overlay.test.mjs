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

test('adjacent movement from rest launches snappily (~27%/49% at 120Hz, ~49%/77% at 60Hz) with zero overshoot and clean settle', () => {
    const omega = _springOmega(90);
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(1, 0, 0);
    // Rest-launch initializes moving axis to v0 = -0.5 * omega * e0 and keeps stationary axis exact +0.
    assert.ok(Math.abs(motion.vx - 0.5 * omega) < 1e-9, `rest-launch vx=${motion.vx}`);
    assert.equal(Object.is(motion.vy, 0), true, 'stationary axis stays +0');

    // 120Hz frame 1 (~8.33ms -> ~27%) and frame 2 / 60Hz frame 1 (~16.67ms -> ~49%)
    // and 60Hz frame 2 (~33.33ms -> ~77%).
    const closedForm = dtMs => {
        const wt = omega * (dtMs / 1000);
        return 1 - Math.exp(-wt) * (1 + 0.5 * wt);
    };
    const f120_1 = motion.tick(1000 / 120);
    assert.ok(Math.abs(f120_1.x - closedForm(1000 / 120)) < 1e-9);
    assert.ok(f120_1.x > 0.25 && f120_1.x < 0.29, `120Hz frame 1 ~27%: ${f120_1.x}`);

    const f120_2 = motion.tick(2000 / 120);
    assert.ok(Math.abs(f120_2.x - closedForm(2000 / 120)) < 1e-9);
    assert.ok(f120_2.x > 0.47 && f120_2.x < 0.51, `120Hz frame 2 / 60Hz frame 1 ~49%: ${f120_2.x}`);

    const f60_2 = motion.tick(2000 / 60);
    assert.ok(Math.abs(f60_2.x - closedForm(2000 / 60)) < 1e-9);
    assert.ok(f60_2.x > 0.75 && f60_2.x < 0.79, `60Hz frame 2 ~77%: ${f60_2.x}`);

    // Within ~60ms remaining error is below 0.5px on a 9px cell (~0.055 cells).
    const at60 = motion.tick(60);
    assert.ok(1 - at60.x < 0.5 / 9, `sub-0.5px remaining error at 60ms: ${1 - at60.x}`);

    // At 90ms: exact closed-form 1 - 4*exp(-6) (~99.01%), then settles cleanly.
    const at90 = motion.tick(90);
    assert.ok(Math.abs(at90.x - (1 - 4 * Math.exp(-6))) < 1e-6, `exact ~99.01% at durationMs: ${at90.x}`);
    const settled = motion.tick(110);
    assert.deepEqual(settled, { x: 1, y: 0 });
    assert.equal(motion.animating, false);
    assert.deepEqual(motion.velocity, { x: 0, y: 0 });

    // Fine sweep proves strictly monotonic progress and 0.000% overshoot.
    const sweep = new SmoothCursorMotion({ duration: 90 });
    sweep.reposition(0, 0, 0);
    sweep.setTarget(1, 0, 0);
    let prev = 0;
    for (let t = 1; t <= 160; t += 1) {
        const p = sweep.tick(t);
        assert.ok(p.x >= prev, `monotonic progress at t=${t}: ${p.x} >= ${prev}`);
        assert.ok(p.x <= 1, `zero overshoot at t=${t}: ${p.x} <= 1`);
        prev = p.x;
    }

    // Diagonal rest-launch stays collinear across both moving axes with zero overshoot.
    const diag = new SmoothCursorMotion({ duration: 90 });
    diag.reposition(0, 0, 0);
    diag.setTarget(2, 1, 0);
    const dp = diag.tick(1000 / 120);
    assert.ok(Math.abs(dp.x - 2 * dp.y) < 1e-9, `collinear diagonal launch: (${dp.x}, ${dp.y})`);
    assert.ok(dp.x <= 2 && dp.y <= 1);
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

test('new target carries live C1 velocity on key repeat without rest-launch reset or overshoot', () => {
    const omega = _springOmega(90);
    const motion = new SmoothCursorMotion({ duration: 90 });
    motion.reposition(0, 0, 0);
    motion.setTarget(1, 0, 0);
    const before = { ...motion.tick(30) };
    const vxBefore = motion.vx;
    assert.ok(vxBefore > 0, 'live velocity before retarget');
    assert.equal(motion.animating, true);
    motion.setTarget(2, 0, 30);
    assert.deepEqual(motion.from, before);
    // Mid-flight retarget preserves exact live C1 velocity instead of re-applying rest-launch.
    assert.ok(Math.abs(motion.vx - vxBefore) < 1e-9, 'C1 velocity preserved across retarget');
    const hypotheticalRestLaunch = -0.5 * omega * (before.x - 2);
    assert.ok(Math.abs(motion.vx - hypotheticalRestLaunch) > 1, 'mid-flight retarget did not apply rest launch');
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

    // Once settled (after an idle gap), the next tap starts from rest with snappy launch velocity.
    motion.setTarget(3, 0, 500);
    assert.ok(Math.abs(motion.vx - 0.5 * omega) < 1e-9, 'post-settle tap resumes rest-launch velocity');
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
