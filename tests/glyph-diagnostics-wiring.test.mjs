import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const readRenderer = name => readFileSync(new URL(`../src/renderer/${name}`, import.meta.url), 'utf8');
const shortcutUtilsSrc = readRenderer('shortcut-utils.js');
const shortcutsSrc = readRenderer('shortcuts.js');

function runPerfCapture(active, snapshot) {
    let now = 0;
    let nextTimerId = 1;
    let nextIntervalId = 1;
    let nextFrameId = 1;
    const timeouts = new Map();
    const intervals = new Map();
    const frames = new Map();
    let capturedText = null;

    const context = {
        console: { log() {}, warn() {}, error() {} },
        navigator: {
            clipboard: {
                writeText(text) {
                    capturedText = text;
                    return Promise.resolve();
                },
            },
        },
        performance: { now: () => now },
        devicePixelRatio: 1,
        innerWidth: 1280,
        innerHeight: 720,
        setTimeout: (fn, ms = 0) => {
            const id = nextTimerId++;
            timeouts.set(id, { id, fn, due: now + (Number(ms) || 0) });
            return id;
        },
        clearTimeout: id => timeouts.delete(id),
        setInterval: (fn, ms = 0) => {
            const id = nextIntervalId++;
            intervals.set(id, { id, fn, ms: Number(ms) || 0 });
            return id;
        },
        clearInterval: id => intervals.delete(id),
        requestAnimationFrame: fn => {
            const id = nextFrameId++;
            frames.set(id, fn);
            return id;
        },
        cancelAnimationFrame: id => frames.delete(id),
        document: {
            addEventListener() {},
            removeEventListener() {},
            getElementById: () => null,
            querySelector: () => null,
        },
        showToast() {},
        _settingsConfig: {},
        TabManager: {
            tabs: active ? [active] : [],
            activeId: active ? active.id : null,
            getActive: () => active,
        },
        getAllPanes: tab => tab.panes,
        __glyphDiagnostics: snapshot ? { snapshot } : undefined,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(shortcutUtilsSrc, context, { filename: 'shortcut-utils.js' });
    vm.runInContext(shortcutsSrc, context, { filename: 'shortcuts.js' });

    const actions = vm.runInContext('SHORTCUT_ACTIONS', context);
    actions.perfCapture();
    assert.equal(context.window.__perfCapturing, true, 'capture started');

    // Trigger the 4000ms deadline timer so finish() runs and cleans up timers/rAF.
    now = 4000;
    for (const [id, entry] of [...timeouts.entries()]) {
        if (entry.due <= now) {
            timeouts.delete(id);
            entry.fn();
        }
    }

    assert.equal(context.window.__perfCapturing, false, 'capture flag cleared on completion');
    assert.equal(timeouts.size, 0, 'deadline timer cleaned up');
    assert.equal(intervals.size, 0, 'timeline interval cleaned up');
    assert.equal(frames.size, 0, 'animation frame cancelled');
    assert.equal(typeof capturedText, 'string', 'report serialized to clipboard');
    return JSON.parse(capturedText);
}

function run(active, snapshot) {
    return runPerfCapture(active, snapshot).glyphs;
}

test('glyph diagnostic module loads before the explicit performance shortcut', () => {
    const html = readFileSync(new URL('../src/renderer.html', import.meta.url), 'utf8');
    const module = html.indexOf('renderer/glyph-diagnostics.js');
    assert.ok(module >= 0 && module < html.indexOf('renderer/shortcuts.js'));
    const report = runPerfCapture({ term: 3 }, term => ({ measured: term }));
    assert.ok(Object.hasOwn(report, 'glyphs'), 'serialized perfCapture report includes glyphs');
});

test('capture reads the current tab, bounds split panes, and tolerates missing diagnostics', () => {
    assert.deepEqual(run({ term: 3 }, term => ({ measured: term })), {
        scope: 'active-tab-at-capture-end', panes: [{ measured: 3 }], truncatedPanes: false,
    });
    const split = { splitRoot: {}, panes: Array.from({ length: 20 }, (_, term) => ({ term })) };
    let calls = 0;
    const result = run(split, term => { calls++; return { measured: term }; });
    assert.equal(calls, 8);
    assert.equal(result.panes.length, 8);
    assert.equal(result.truncatedPanes, true);
    assert.deepEqual(run(null), { scope: 'active-tab-at-capture-end', panes: [], truncatedPanes: false });
    assert.deepEqual(run({ term: 3 }).panes, [null]);
    assert.deepEqual(run({ term: 3 }, () => { throw Error('disposed'); }), { unavailable: true });
});
