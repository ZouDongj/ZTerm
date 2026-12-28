// Regression tests for settings-dropdown.js and color-picker.js stability:
// 1. renderer.html load order (settings-dropdown < settings < color-picker < shortcuts)
// 2. convertSelects() rebuilds when option labels change at same value/index
// 3. dropdown wheel handler never invokes forced-reflow getBoundingClientRect
// 4. color-picker drag listeners clean up on mouseup, blur, pointercancel, and closeColorPicker()
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

function mkClassList() {
    const set = new Set();
    return {
        add: (...c) => c.forEach(k => set.add(k)),
        remove: (...c) => c.forEach(k => set.delete(k)),
        toggle: (k, force) => (force === undefined ? (set.has(k) ? (set.delete(k), false) : (set.add(k), true)) : (force ? (set.add(k), true) : (set.delete(k), false))),
        contains: (k) => set.has(k),
    };
}

function mkDomEl(tag = 'DIV') {
    const listeners = new Map();
    const el = {
        tagName: tag.toUpperCase(),
        id: '',
        className: '',
        style: {},
        dataset: {},
        value: '',
        textContent: '',
        options: [],
        selectedIndex: 0,
        scrollTop: 0,
        clientHeight: 100,
        scrollHeight: 300,
        children: [],
        parentNode: null,
        classList: mkClassList(),
        _rectCalls: 0,
        setAttribute(k, v) { this['$' + k] = String(v); },
        getAttribute(k) { return this['$' + k] ?? null; },
        appendChild(child) {
            if (child.parentNode) child.remove();
            child.parentNode = this;
            this.children.push(child);
            return child;
        },
        insertBefore(child, ref) {
            if (child.parentNode) child.remove();
            child.parentNode = this;
            const i = ref ? this.children.indexOf(ref) : -1;
            if (i >= 0) this.children.splice(i, 0, child);
            else this.children.push(child);
            return child;
        },
        remove() {
            if (!this.parentNode) return;
            const i = this.parentNode.children.indexOf(this);
            if (i >= 0) this.parentNode.children.splice(i, 1);
            this.parentNode = null;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        },
        dispatchEvent(ev) {
            const list = (listeners.get(ev.type) || []).slice();
            for (const fn of list) fn(ev);
        },
        getBoundingClientRect() {
            this._rectCalls++;
            return { left: 0, top: 0, width: 100, height: 100 };
        },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel) {
            const cls = sel.startsWith('.') ? sel.slice(1) : null;
            const out = [];
            const walk = (node) => {
                for (const c of node.children) {
                    if (cls && String(c.className || '').split(/\s+/).includes(cls)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        },
    };
    return el;
}

function loadPickerTestVm() {
    const docListeners = new Map();
    const winListeners = new Map();
    const els = new Map();
    const selects = [];

    const addTo = (map, type, fn) => {
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(fn);
    };
    const removeFrom = (map, type, fn) => {
        const list = map.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
    };
    const dispatchOn = (map, type, ev = {}) => {
        for (const fn of (map.get(type) || []).slice()) fn({ type, ...ev });
    };

    for (const id of ['cp-r', 'cp-g', 'cp-b', 'cp-hex', 'cp-canvas', 'cp-canvas-dot', 'cp-hue', 'cp-hue-dot', 'color-picker-overlay']) {
        const el = mkDomEl(['cp-r', 'cp-g', 'cp-b', 'cp-hex'].includes(id) ? 'INPUT' : 'DIV');
        el.id = id;
        els.set(id, el);
    }

    const context = {
        console,
        setTimeout: () => 0,
        pushModalLayer() {},
        removeModalLayer() {},
        updateAccentDot() {},
        saveAppearance() {},
        document: {
            getElementById: (id) => els.get(id) || null,
            createElement: (tag) => mkDomEl(tag),
            querySelectorAll: (sel) => (sel === 'select.styled-select' ? selects : []),
            addEventListener: (type, fn) => addTo(docListeners, type, fn),
            removeEventListener: (type, fn) => removeFrom(docListeners, type, fn),
        },
        addEventListener: (type, fn) => addTo(winListeners, type, fn),
        removeEventListener: (type, fn) => removeFrom(winListeners, type, fn),
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(read('src/renderer/color-utils.js'), context, { filename: 'color-utils.js' });
    vm.runInContext(read('src/renderer/settings-dropdown.js'), context, { filename: 'settings-dropdown.js' });
    vm.runInContext(read('src/renderer/color-picker.js'), context, { filename: 'color-picker.js' });

    return {
        context,
        els,
        selects,
        docListenerCount: (type) => (docListeners.get(type) || []).length,
        winListenerCount: (type) => (winListeners.get(type) || []).length,
        dispatchDoc: (type, ev) => dispatchOn(docListeners, type, ev),
        dispatchWin: (type, ev) => dispatchOn(winListeners, type, ev),
    };
}

test('renderer.html loads settings-dropdown.js, settings.js, color-picker.js, and shortcuts.js in order', () => {
    const html = read('src/renderer.html');
    const idxOf = (f) => html.indexOf(`<script src="renderer/${f}"></script>`);
    const dropdownIdx = idxOf('settings-dropdown.js');
    const settingsIdx = idxOf('settings.js');
    const pickerIdx = idxOf('color-picker.js');
    const shortcutsIdx = idxOf('shortcuts.js');
    assert.ok(dropdownIdx > 0, 'settings-dropdown.js present');
    assert.ok(settingsIdx > dropdownIdx, 'settings.js loads after settings-dropdown.js');
    assert.ok(pickerIdx > settingsIdx, 'color-picker.js loads after settings.js');
    assert.ok(shortcutsIdx > pickerIdx, 'shortcuts.js loads after color-picker.js');

    const overlayTag = html.match(/<div[^>]*id="color-picker-overlay"[^>]*>/)?.[0] || '';
    assert.ok(overlayTag && !overlayTag.includes('onclick='), '#color-picker-overlay must not carry inline onclick');
});

test('convertSelects rebuilds when an option label changes at the same value and skips identical calls', () => {
    const env = loadPickerTestVm();
    const field = mkDomEl('DIV');
    const sel = mkDomEl('SELECT');
    sel.className = 'styled-select';
    sel.options = [
        { value: 'p1', text: 'Prod v1', selected: true },
        { value: 'p2', text: 'Staging', selected: false },
    ];
    sel.selectedIndex = 0;
    field.appendChild(sel);
    env.selects.push(sel);

    env.context.convertSelects();
    const firstWrapper = field.querySelector('.cust-dropdown');
    assert.ok(firstWrapper, 'wrapper created');
    assert.equal(firstWrapper.querySelector('.dd-trigger').textContent, 'Prod v1');
    assert.equal(firstWrapper.querySelectorAll('.dd-option')[0].textContent, 'Prod v1');

    // Unchanged call keeps existing DOM wrapper in place.
    env.context.convertSelects();
    assert.equal(field.querySelector('.cust-dropdown'), firstWrapper);

    // Same option values, length, and selectedIndex, but renamed text -> must rebuild.
    sel.options[0].text = 'Prod v2 (Renamed)';
    env.context.convertSelects();
    const rebuiltWrapper = field.querySelector('.cust-dropdown');
    assert.ok(rebuiltWrapper && rebuiltWrapper !== firstWrapper, 'renamed option must rebuild dropdown');
    assert.equal(rebuiltWrapper.querySelector('.dd-trigger').textContent, 'Prod v2 (Renamed)');
    assert.equal(rebuiltWrapper.querySelectorAll('.dd-option')[0].textContent, 'Prod v2 (Renamed)');
});

test('settings dropdown wheel handler prevents scroll chaining without calling unused getBoundingClientRect', () => {
    const env = loadPickerTestVm();
    const field = mkDomEl('DIV');
    const sel = mkDomEl('SELECT');
    sel.className = 'styled-select';
    sel.options = [{ value: 'a', text: 'A', selected: true }];
    field.appendChild(sel);
    env.selects.push(sel);

    env.context.convertSelects();
    const menu = field.querySelector('.dd-menu');
    menu.scrollTop = 50;
    menu.clientHeight = 100;
    menu.scrollHeight = 300;
    let stopped = 0;
    menu.dispatchEvent({ type: 'wheel', deltaY: 10, stopPropagation() { stopped++; } });
    assert.equal(stopped, 1);
    assert.equal(menu._rectCalls, 0, 'wheel handler must not call getBoundingClientRect');
});

test('color picker cleans up drag listeners on mouseup, blur, pointercancel, buttons=0, re-open, and closeColorPicker', () => {
    const env = loadPickerTestVm();
    const assertAllCleared = (label) => {
        assert.equal(env.docListenerCount('mousemove'), 0, `${label}: mousemove cleared`);
        assert.equal(env.docListenerCount('mouseup'), 0, `${label}: mouseup cleared`);
        assert.equal(env.docListenerCount('pointercancel'), 0, `${label}: pointercancel cleared`);
        assert.equal(env.winListenerCount('blur'), 0, `${label}: blur cleared`);
    };
    const assertAllArmed = (label) => {
        assert.equal(env.docListenerCount('mousemove'), 1, `${label}: mousemove armed`);
        assert.equal(env.docListenerCount('mouseup'), 1, `${label}: mouseup armed`);
        assert.equal(env.docListenerCount('pointercancel'), 1, `${label}: pointercancel armed`);
        assert.equal(env.winListenerCount('blur'), 1, `${label}: blur armed`);
    };

    env.context.openColorPicker('#336699', () => {});
    const canvas = env.els.get('cp-canvas');
    const hue = env.els.get('cp-hue');

    // 1. Canvas mousedown -> mousemove(buttons=1) updates color/dot -> mouseup clears all listeners.
    canvas.onmousedown({ clientX: 25, clientY: 25, button: 0 });
    assertAllArmed('after canvas mousedown');
    assert.equal(env.els.get('cp-canvas-dot').style.left, '25%');
    env.dispatchDoc('mousemove', { clientX: 60, clientY: 40, buttons: 1 });
    assertAllArmed('while primary button held');
    assert.equal(env.els.get('cp-canvas-dot').style.left, '60%');
    env.dispatchDoc('mouseup');
    assertAllCleared('after mouseup');

    // 2. Starting a second drag before releasing replaces prior listeners rather than stacking them.
    canvas.onmousedown({ clientX: 10, clientY: 10, button: 0 });
    hue.onmousedown({ clientX: 50, clientY: 5, button: 0 });
    assertAllArmed('after canvas->hue re-drag');
    assert.equal(env.els.get('cp-hue-dot').style.left, '50%');

    // 3. Closing picker mid-drag clears active listeners so subsequent mousemove does not mutate color.
    env.context.closeColorPicker();
    assertAllCleared('after closeColorPicker');
    const hexBefore = env.els.get('cp-hex').value;
    env.dispatchDoc('mousemove', { clientX: 99, clientY: 99, buttons: 1 });
    assert.equal(env.els.get('cp-hex').value, hexBefore);

    // 4. Window blur mid-drag also cleans up listeners.
    env.context.openColorPicker('#336699', () => {});
    hue.onmousedown({ clientX: 20, clientY: 5 });
    assertAllArmed('before blur');
    env.dispatchWin('blur');
    assertAllCleared('after blur');

    // 5. pointercancel mid-drag also cleans up listeners.
    canvas.onmousedown({ clientX: 40, clientY: 40 });
    assertAllArmed('before pointercancel');
    env.dispatchDoc('pointercancel');
    assertAllCleared('after pointercancel');

    // 6. mousemove with buttons=0 (e.g. button released outside WebView2) aborts drag without applying point.
    canvas.onmousedown({ clientX: 40, clientY: 40 });
    const hexHeld = env.els.get('cp-hex').value;
    env.dispatchDoc('mousemove', { clientX: 99, clientY: 99, buttons: 0 });
    assertAllCleared('after buttons=0 mousemove');
    assert.equal(env.els.get('cp-hex').value, hexHeld);

    // 7. Reopening picker mid-drag clears prior drag listeners defensively.
    canvas.onmousedown({ clientX: 30, clientY: 30, button: 0 });
    assertAllArmed('before re-open');
    env.context.openColorPicker('#112233', () => {});
    assertAllCleared('after re-open');

    // 8. Right-click on canvas or hue ignores mousedown and leaves listeners idle and color unchanged.
    const hexBeforeRightClick = env.els.get('cp-hex').value;
    canvas.onmousedown({ clientX: 80, clientY: 80, button: 2 });
    hue.onmousedown({ clientX: 80, clientY: 5, button: 2 });
    assertAllCleared('after right-click');
    assert.equal(env.els.get('cp-hex').value, hexBeforeRightClick);

    // 9. Backdrop drag-release isolation & primary-button checks:
    // - dragging from canvas onto backdrop keeps picker open (even if right-click hits backdrop mid-drag)
    // - right-clicking backdrop directly does not arm backdrop-close for a later drag release
    // - dragging from backdrop back inside panel/canvas keeps picker open
    // - direct primary click on backdrop closes picker
    const overlay = env.els.get('color-picker-overlay');
    assert.equal(overlay.classList.contains('open'), true);
    overlay.onmousedown({ target: overlay, button: 2 });
    overlay.onmousedown({ target: canvas, button: 0 });
    overlay.onmousedown({ target: overlay, button: 2 });
    overlay.onclick({ target: overlay });
    assert.equal(overlay.classList.contains('open'), true, 'drag release and backdrop right-clicks keep picker open');

    overlay.onmousedown({ target: overlay, button: 0 });
    overlay.onmouseup({ target: canvas, button: 0 });
    overlay.onclick({ target: overlay });
    assert.equal(overlay.classList.contains('open'), true, 'backdrop press dragged into panel keeps picker open');

    overlay.onmousedown({ target: overlay, button: 0 });
    overlay.onmouseup({ target: overlay, button: 0 });
    overlay.onclick({ target: overlay });
    assert.equal(overlay.classList.contains('open'), false, 'direct primary backdrop click closes picker');
});
