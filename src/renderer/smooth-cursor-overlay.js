// ZTerm - smooth cursor motion model (pure kinematics, DOM/WebGL-independent).
// Consumed by xterm-smooth-cursor.js and directly unit-testable without a browser.

const _smoothCursorRoot = typeof globalThis !== 'undefined' ? globalThis : this;

// Critically damped (zeta = 1) spring calibration:
// omega0 = 6.0 / (durationMs / 1000) (~66.67 rad/s at 90ms). From rest, each
// moving axis launches with v0 = -0.5 * omega0 * e0 (well inside the
// |v0| <= omega0 * |e0| zero-overshoot bound), matching easeOutCubic's snappy
// single-step launch (~27%/49% at 120Hz frame 1/2, ~49%/77% at 60Hz, <0.5px
// by ~60ms) while preserving exact C1 live velocity handoff on mid-flight
// retargets. Settles cleanly once position/velocity fall below sub-pixel
// thresholds or at the hard cap.
const SPRING_OMEGA_FACTOR = 6.0;
const SPRING_REST_LAUNCH_RATIO = 0.5;
const SPRING_SETTLE_POS_EPS = 0.01;
const SPRING_SETTLE_VEL_EPS = 0.5;
const SPRING_HARD_CAP_MULTIPLIER = 2.5;
const SPRING_HARD_CAP_MIN_MS = 250;

function _smoothFinite(value, fallback = 0) {
    return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function _smoothDistance(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
}

function _smoothEaseOutCubic(progress) {
    const p = Math.max(0, Math.min(1, progress));
    return 1 - Math.pow(1 - p, 3);
}

function _springOmega(durationMs) {
    return SPRING_OMEGA_FACTOR / (durationMs / 1000);
}

function _springHardCapMs(durationMs) {
    return Math.max(durationMs * SPRING_HARD_CAP_MULTIPLIER, SPRING_HARD_CAP_MIN_MS);
}

// Exact no-overshoot velocity clamp on retarget for a critically damped spring:
// e(t) = exp(-w*t) * (e0 + (v0 + w*e0)*t) crosses 0 for t > 0 iff e0 and
// (v0 + w*e0) have opposite signs (or e0 === 0 with v0 !== 0). Clamping
// |v0| <= w*|e0| when moving toward the target guarantees 0% overshoot into
// adjacent cells while preserving C1 velocity continuity during key repeat.
function _clampSpringVelocity(e0, v0, omega) {
    if (e0 === 0) return 0;
    if (e0 * v0 < 0) {
        const maxSpeed = omega * Math.abs(e0);
        if (Math.abs(v0) > maxSpeed) {
            return -Math.sign(e0) * maxSpeed;
        }
    }
    return v0;
}

function _evalCriticallyDampedAxis(target, e0, v0, omega, dtSec) {
    const decay = Math.exp(-omega * dtSec);
    const c2 = v0 + omega * e0;
    const err = decay * (e0 + c2 * dtSec);
    const vel = decay * (v0 - omega * c2 * dtSec);
    return { pos: target + err, err, vel };
}

class SmoothCursorMotion {
    constructor({ duration = 90, jumpDistance = 8, now = () => performance.now() } = {}) {
        this.duration = Math.max(0, _smoothFinite(duration, 90));
        this.jumpDistance = Math.max(0, _smoothFinite(jumpDistance, 8));
        this.now = now;
        this.position = { x: 0, y: 0 };
        this.target = { x: 0, y: 0 };
        this.from = { x: 0, y: 0 };
        this.velocity = { x: 0, y: 0 };
        this._initialVelocity = { x: 0, y: 0 };
        this.startedAt = 0;
        this.animating = false;
        this.initialized = false;
        this.disposed = false;
    }

    get vx() {
        return this.velocity.x;
    }

    get vy() {
        return this.velocity.y;
    }

    _resetVelocity() {
        this.velocity = { x: 0, y: 0 };
        this._initialVelocity = { x: 0, y: 0 };
    }

    _point(x, y) {
        return { x: _smoothFinite(x), y: _smoothFinite(y) };
    }

    setTarget(x, y, at = this.now()) {
        if (this.disposed) return this.position;
        const target = this._point(x, y);
        if (!this.initialized) {
            this.position = { ...target };
            this.from = { ...target };
            this.target = { ...target };
            this._resetVelocity();
            this.startedAt = _smoothFinite(at);
            this.initialized = true;
            this.animating = false;
            return this.position;
        }
        // Advance to the exact current position and velocity before retargeting
        // so key-repeat bursts carry live C1 momentum instead of spiking velocity.
        this.tick(at);
        this.from = { ...this.position };
        this.target = { ...target };
        this.startedAt = _smoothFinite(at);
        const duration = Math.max(0, _smoothFinite(this.duration, 0));
        if (duration === 0 || _smoothDistance(this.position, target) > this.jumpDistance) {
            this.position = { ...target };
            this.from = { ...target };
            this._resetVelocity();
            this.animating = false;
        } else if (this.position.x === target.x && this.position.y === target.y) {
            this._resetVelocity();
            this.animating = false;
        } else {
            const omega = _springOmega(duration);
            const ex = this.from.x - target.x;
            const ey = this.from.y - target.y;
            const fromRest = !this.animating && this.velocity.x === 0 && this.velocity.y === 0;
            const rawVx = fromRest ? -SPRING_REST_LAUNCH_RATIO * omega * ex : this.velocity.x;
            const rawVy = fromRest ? -SPRING_REST_LAUNCH_RATIO * omega * ey : this.velocity.y;
            const vx0 = _clampSpringVelocity(ex, rawVx, omega);
            const vy0 = _clampSpringVelocity(ey, rawVy, omega);
            this._initialVelocity = { x: vx0, y: vy0 };
            this.velocity = { x: vx0, y: vy0 };
            this.animating = true;
        }
        return this.position;
    }

    reposition(x, y, at = this.now()) {
        if (this.disposed) return this.position;
        const point = this._point(x, y);
        this.position = { ...point };
        this.from = { ...point };
        this.target = { ...point };
        this._resetVelocity();
        this.startedAt = _smoothFinite(at);
        this.initialized = true;
        this.animating = false;
        return this.position;
    }

    snap(x, y, at = this.now()) {
        return this.reposition(x, y, at);
    }

    tick(at = this.now()) {
        if (this.disposed || !this.initialized || !this.animating) return this.position;
        const duration = Math.max(0, _smoothFinite(this.duration, 0));
        if (duration === 0) {
            this.position = { ...this.target };
            this._resetVelocity();
            this.animating = false;
            return this.position;
        }
        const elapsedMs = Math.max(0, _smoothFinite(at) - this.startedAt);
        const hardCapMs = _springHardCapMs(duration);
        if (elapsedMs >= hardCapMs) {
            this.position = { ...this.target };
            this._resetVelocity();
            this.animating = false;
            return this.position;
        }
        const omega = _springOmega(duration);
        const dtSec = elapsedMs / 1000;
        const sx = _evalCriticallyDampedAxis(
            this.target.x,
            this.from.x - this.target.x,
            this._initialVelocity.x,
            omega,
            dtSec,
        );
        const sy = _evalCriticallyDampedAxis(
            this.target.y,
            this.from.y - this.target.y,
            this._initialVelocity.y,
            omega,
            dtSec,
        );
        if (Math.abs(sx.err) < SPRING_SETTLE_POS_EPS
            && Math.abs(sy.err) < SPRING_SETTLE_POS_EPS
            && Math.abs(sx.vel) < SPRING_SETTLE_VEL_EPS
            && Math.abs(sy.vel) < SPRING_SETTLE_VEL_EPS) {
            this.position = { ...this.target };
            this._resetVelocity();
            this.animating = false;
            return this.position;
        }
        this.position = { x: sx.pos, y: sy.pos };
        this.velocity = { x: sx.vel, y: sy.vel };
        return this.position;
    }

    dispose() {
        this.disposed = true;
        this.animating = false;
        this._resetVelocity();
    }
}

_smoothCursorRoot.SmoothCursorMotion = SmoothCursorMotion;
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        SmoothCursorMotion,
        _smoothEaseOutCubic,
        _clampSpringVelocity,
        _evalCriticallyDampedAxis,
        _springOmega,
        _springHardCapMs,
    };
}
