// ZTerm - smooth cursor motion model (pure kinematics, DOM/WebGL-independent).
// Consumed by xterm-smooth-cursor.js and directly unit-testable without a browser.

const _smoothCursorRoot = typeof globalThis !== 'undefined' ? globalThis : this;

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

class SmoothCursorMotion {
    constructor({ duration = 90, jumpDistance = 8, now = () => performance.now() } = {}) {
        this.duration = Math.max(0, _smoothFinite(duration, 90));
        this.jumpDistance = Math.max(0, _smoothFinite(jumpDistance, 8));
        this.now = now;
        this.position = { x: 0, y: 0 };
        this.target = { x: 0, y: 0 };
        this.from = { x: 0, y: 0 };
        this.startedAt = 0;
        this.animating = false;
        this.initialized = false;
        this.disposed = false;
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
            this.startedAt = _smoothFinite(at);
            this.initialized = true;
            this.animating = false;
            return this.position;
        }
        // Continue from the current visual position when a new target arrives
        // during an existing animation, rather than restarting from the old cell.
        this.tick(at);
        this.from = { ...this.position };
        this.target = { ...target };
        this.startedAt = _smoothFinite(at);
        if (this.duration === 0 || _smoothDistance(this.position, target) > this.jumpDistance) {
            this.position = { ...target };
            this.from = { ...target };
            this.animating = false;
        } else {
            this.animating = this.position.x !== target.x || this.position.y !== target.y;
        }
        return this.position;
    }

    reposition(x, y, at = this.now()) {
        if (this.disposed) return this.position;
        const point = this._point(x, y);
        this.position = { ...point };
        this.from = { ...point };
        this.target = { ...point };
        this.startedAt = _smoothFinite(at);
        this.initialized = true;
        this.animating = false;
        return this.position;
    }

    tick(at = this.now()) {
        if (this.disposed || !this.initialized || !this.animating) return this.position;
        if (this.duration === 0) {
            this.position = { ...this.target };
            this.animating = false;
            return this.position;
        }
        const elapsed = Math.max(0, _smoothFinite(at) - this.startedAt);
        const progress = Math.min(1, elapsed / this.duration);
        const eased = _smoothEaseOutCubic(progress);
        this.position = {
            x: this.from.x + (this.target.x - this.from.x) * eased,
            y: this.from.y + (this.target.y - this.from.y) * eased,
        };
        if (progress >= 1) {
            this.position = { ...this.target };
            this.animating = false;
        }
        return this.position;
    }

    dispose() {
        this.disposed = true;
        this.animating = false;
    }
}

_smoothCursorRoot.SmoothCursorMotion = SmoothCursorMotion;
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SmoothCursorMotion, _smoothEaseOutCubic };
}
