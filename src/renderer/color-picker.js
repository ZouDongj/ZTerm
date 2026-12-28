// ZTerm - custom HSV/RGB/hex color picker modal overlay
// Depends on color-utils.js, utils.js, state.js, and settings.js (saveAppearance); loads after settings.js and before shortcuts.js.

// ── Custom Color Picker ──
let _cpHue = 210, _cpSat = 0.5, _cpVal = 0.9;

let _cpCallback = null;
let _cpDragCleanup = null;
let _cpOverlayMouseDownOnBackdrop = false;

function _clearColorPickerDrag() {
    if (_cpDragCleanup) {
        _cpDragCleanup();
        _cpDragCleanup = null;
    }
}

function _startColorPickerDrag(handler, e) {
    if (typeof e?.button === 'number' && e.button !== 0) return;
    _clearColorPickerDrag();
    handler(e);
    const move = (ev) => {
        // Recover cleanly when the primary button was released outside the
        // viewport (where WebView2 misses mouseup without window blur).
        if (typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
            _clearColorPickerDrag();
            return;
        }
        handler(ev);
    };
    const stop = () => _clearColorPickerDrag();
    _cpDragCleanup = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', stop);
        document.removeEventListener('pointercancel', stop);
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('blur', stop);
        }
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
    document.addEventListener('pointercancel', stop);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('blur', stop);
    }
}

function openColorPicker(initialHex, callback) {
    _clearColorPickerDrag();
    _cpOverlayMouseDownOnBackdrop = false;
    const overlay = document.getElementById('color-picker-overlay');
    const hex = initialHex || document.getElementById('set-accent')?.value || '#61afef';
    _cpCallback = callback || null;
    const rgb = hexToRgb(hex);
    if (rgb) {
        const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        _cpHue = hsv.h; _cpSat = hsv.s; _cpVal = hsv.v;
    }
    updateColorPickerUI();
    overlay.classList.add('open');
    initColorPickerEvents();
    // The picker is not an .overlay (it stacks ABOVE one — e.g. opened from
    // the highlight edit dialog), so it joins the modal layer stack: Esc peels
    // it and global shortcuts stay blocked while it is open.
    if (typeof pushModalLayer === 'function') pushModalLayer('color-picker-overlay', closeColorPicker);
}

function closeColorPicker() {
    _clearColorPickerDrag();
    _cpOverlayMouseDownOnBackdrop = false;
    document.getElementById('color-picker-overlay').classList.remove('open');
    if (typeof removeModalLayer === 'function') removeModalLayer('color-picker-overlay');
    _cpCallback = null;
}

function confirmColorPicker() {
    const rgb = hsvToRgb(_cpHue, _cpSat, _cpVal);
    const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
    if (_cpCallback) {
        _cpCallback(hex);
        closeColorPicker();
        return;
    }
    const input = document.getElementById('set-accent');
    if (input) {
        input.value = hex;
        // Swatch .active / aria-checked / tabindex sync lives in updateAccentDot.
        updateAccentDot();
        saveAppearance();
    }
    closeColorPicker();
}

function updateColorPickerUI() {
    const rgb = hsvToRgb(_cpHue, _cpSat, _cpVal);
    const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
    const pureHue = hsvToRgb(_cpHue, 1, 1);

    // Canvas background: hue gradient
    const canvas = document.getElementById('cp-canvas');
    canvas.style.background = `linear-gradient(to right, #fff, transparent), linear-gradient(to top, #000, transparent), rgb(${pureHue.r},${pureHue.g},${pureHue.b})`;

    // Canvas dot position
    const dot = document.getElementById('cp-canvas-dot');
    dot.style.left = (_cpSat * 100) + '%';
    dot.style.top = ((1 - _cpVal) * 100) + '%';

    // Hue dot position
    const hueDot = document.getElementById('cp-hue-dot');
    hueDot.style.left = (_cpHue / 360 * 100) + '%';

    // Inputs
    document.getElementById('cp-r').value = rgb.r;
    document.getElementById('cp-g').value = rgb.g;
    document.getElementById('cp-b').value = rgb.b;
    document.getElementById('cp-hex').value = hex;
}

function initColorPickerEvents() {
    const canvas = document.getElementById('cp-canvas');
    const hue = document.getElementById('cp-hue');

    const canvasHandler = (e) => {
        const rect = canvas.getBoundingClientRect();
        _cpSat = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        _cpVal = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
        updateColorPickerUI();
    };

    const hueHandler = (e) => {
        const rect = hue.getBoundingClientRect();
        _cpHue = Math.max(0, Math.min(360, (e.clientX - rect.left) / rect.width * 360));
        updateColorPickerUI();
    };

    const overlay = document.getElementById('color-picker-overlay');
    if (overlay) {
        overlay.onmousedown = (e) => {
            if (typeof e?.button === 'number' && e.button !== 0) return;
            _cpOverlayMouseDownOnBackdrop = (e.target === overlay);
        };
        overlay.onmouseup = (e) => {
            if (typeof e?.button === 'number' && e.button !== 0) return;
            if (e.target !== overlay) _cpOverlayMouseDownOnBackdrop = false;
        };
        overlay.onclick = (e) => {
            const shouldClose = _cpOverlayMouseDownOnBackdrop && e.target === overlay;
            _cpOverlayMouseDownOnBackdrop = false;
            if (shouldClose) closeColorPicker();
        };
    }

    canvas.onmousedown = (e) => _startColorPickerDrag(canvasHandler, e);

    hue.onmousedown = (e) => _startColorPickerDrag(hueHandler, e);

    // RGB input changes
    ['cp-r', 'cp-g', 'cp-b'].forEach(id => {
        document.getElementById(id).onchange = () => {
            // Clamp to 0-255: an out-of-range component would push HSV past
            // its bounds and make the confirmed hex invalid.
            const clamp8 = (v) => Math.max(0, Math.min(255, parseInt(v) || 0));
            const r = clamp8(document.getElementById('cp-r').value);
            const g = clamp8(document.getElementById('cp-g').value);
            const b = clamp8(document.getElementById('cp-b').value);
            const hsv = rgbToHsv(r, g, b);
            _cpHue = hsv.h; _cpSat = hsv.s; _cpVal = hsv.v;
            updateColorPickerUI();
        };
    });

    // Hex input change
    document.getElementById('cp-hex').onchange = () => {
        const rgb = hexToRgb(document.getElementById('cp-hex').value);
        if (rgb) {
            const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
            _cpHue = hsv.h; _cpSat = hsv.s; _cpVal = hsv.v;
            updateColorPickerUI();
        }
    };
}
