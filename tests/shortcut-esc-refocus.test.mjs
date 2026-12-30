// Regression: Escape closing an overlay restored focus only via
// `tab.term.focus()`, which splits skip entirely (a split tab's term slot is
// null — tabs.js moves the terminal onto panes). Focus fell to <body> and
// typing did nothing. Fix: the Esc branch delegates to the split-aware
// _refocusActiveTerminal() on the same 50ms delay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadMainMinimalVm } from './helpers/main-minimal-vm.mjs';

function fixture(activeTab) {
    let overlayOpen = false;
    const vm = loadMainMinimalVm({
        scripts: ['shortcut-utils.js', 'shortcuts.js'],
        document: {
            getElementById: () => null,
            querySelector: sel => (sel === '.overlay.open' && overlayOpen ? { sentinel: true } : null),
            querySelectorAll: () => [],
        },
        globals: {
            _settingsConfig: {},
            showToast() {},
            TabManager: { getActive: () => activeTab, tabs: [] },
            getAllPanes: tab => tab._panes,
            closeAllOverlays: () => { overlayOpen = false; },
        },
    });
    return {
        context: vm.ctx,
        keydown: (init) => vm.fireDocKeydown(init, true),
        openOverlay: () => { overlayOpen = true; },
        isOverlayOpen: () => overlayOpen,
        advance: vm.advance,
    };
}

const mkTerm = () => ({ focusCalls: 0, focus() { this.focusCalls++; } });
// Escape's target is never an inline-edit input in these scenarios.
const ESC_TARGET = { tagName: 'TEXTAREA', classList: { contains: () => false } };

test('Escape closing an overlay refocuses the focused pane of a split tab', () => {
    const p1 = { id: 'p1', focused: false, term: mkTerm() };
    const p2 = { id: 'p2', focused: true, term: mkTerm() };
    const tab = { id: 't_split', type: 'local', term: null, splitRoot: {}, _panes: [p1, p2] };
    const f = fixture(tab);
    f.openOverlay();

    const ev = f.keydown({ key: 'Escape', target: ESC_TARGET });
    assert.equal(ev.defaultPrevented, true, 'the Esc keydown is consumed');
    assert.equal(f.isOverlayOpen(), false, 'the overlay was closed');
    assert.equal(p2.term.focusCalls, 0, 'the refocus keeps its 50ms delay');

    f.advance(50);
    assert.equal(p2.term.focusCalls, 1, 'the focused pane terminal is refocused');
    assert.equal(p1.term.focusCalls, 0, 'the unfocused pane is left alone');
});

test('(guard) Escape closing an overlay still refocuses a single-terminal tab', () => {
    const tab = { id: 't_single', type: 'local', term: mkTerm() };
    const f = fixture(tab);
    f.openOverlay();
    f.keydown({ key: 'Escape', target: ESC_TARGET });
    f.advance(50);
    assert.equal(tab.term.focusCalls, 1);
});

test('(guard) Escape closing an overlay over the settings tab focuses nothing', () => {
    const tab = { id: 't_settings', type: 'settings', term: null };
    const f = fixture(tab);
    f.openOverlay();
    f.keydown({ key: 'Escape', target: ESC_TARGET });
    assert.doesNotThrow(() => f.advance(50));
});
