// ZTerm - customizable double-click word separators unit tests (node --test)
// Covers the terminal.wordSeparators wiring (issue #8):
//   - _normalizeWordSeparators (utils.js): '' means "vendored default"; the
//     configured string is kept verbatim (spaces/quotes are literal chars).
//   - _buildTerminalOptions (terminal.js): the xterm wordSeparator option is
//     passed ONLY when the user configured a non-empty string, so an unset
//     config keeps following the vendored default (no hardcoded copy).
//   - saveTerminal (settings.js): persists the raw input string and
//     live-applies it to every open terminal (tab + split panes); assigning ''
//     resets to the vendored default (xterm's option sanitizer substitutes its
//     own default for falsy values -- verified in src/vendor/xterm.js).
// The renderer sources are browser global scripts (preload-injected globals)
// and cannot be imported in node, so loadPersistenceVm loads the FULL
// production stack (utils.js, terminal.js, color-utils.js, font-governance.js,
// split-layout.js, split.js, settings-dropdown.js, settings.js, state.js,
// shortcuts.js, and main.js) with zero source slicing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPersistenceVm } from './helpers/persistence-vm.mjs';

// A sample non-empty separator set; tests must not depend on the vendored
// default's exact value (it may change in future vendor updates).
const ANY_NON_EMPTY = ' /:';

// Runs the FULL utils.js + terminal.js + settings stack against a given
// settings config and returns _buildTerminalOptions().
function buildOptions(config) {
    const f = loadPersistenceVm({
        includeTerminal: true,
        initialSettings: config,
    });
    return f.context._buildTerminalOptions();
}

// Loads the FULL persistence + terminal + settings stack via loadPersistenceVm.
// `tabs` carry fake xterm terminals whose options object records live assignments.
function loadSettingsVm({ tabs = [] } = {}) {
    const f = loadPersistenceVm({
        includeTerminal: true,
        tabs,
        inputs: {
            'set-font-size': '16',
            'set-line-height': '1.125',
            'set-font-weight': '400',
            'set-font-weight-bold': '600',
            'set-accent': '#61afef',
            'set-contrast': '4',
            'set-scrollback': '10000',
            'set-word-separators': '',
        },
    });
    for (const id of ['set-font', 'set-ui-font', 'set-ui-fallback-font', 'set-fallback-font', 'set-terminal-scheme']) {
        const sel = f.doc.createElement('select');
        sel.id = id;
        Object.defineProperty(sel, 'options', { get() { return this.children; }, configurable: true });
        if (id === 'set-terminal-scheme') sel.value = 'onedark';
        f.elements.settingsPane.appendChild(sel);
    }
    return {
        context: f.context,
        doc: f.doc,
        calls: f.calls,
        toasts: f.toasts,
        terminalPayload: () => f.calls.filter(c => c.command === 'save-terminal-settings').pop()?.payload,
    };
}

// A fake xterm terminal: plain options object, so live assignments are
// recorded verbatim (including the '' reset value).
function mkTerm() {
    return { options: {} };
}

// -- _normalizeWordSeparators ----------------------------------------------

test('_normalizeWordSeparators：未设置、空串或非字符串返回空串（表示跟随内置默认）', () => {
    const f = loadPersistenceVm({ includeTerminal: true });
    for (const v of [undefined, null, '', 42, {}, true]) {
        assert.equal(f.context._normalizeWordSeparators(v), '', `value ${JSON.stringify(v)}`);
    }
});

test('_normalizeWordSeparators：非空字符串按原样返回（含空格、引号、反引号）', () => {
    const f = loadPersistenceVm({ includeTerminal: true });
    for (const v of ['/', ' /:', ' ()[]{}\',"`', '  ', '\t']) {
        assert.equal(f.context._normalizeWordSeparators(v), v, `value ${JSON.stringify(v)} must survive verbatim`);
    }
});

// -- _buildTerminalOptions passes wordSeparator only when configured ------

test('_buildTerminalOptions：未配置时不包含 wordSeparator 键（跟随内置默认）', () => {
    for (const config of [{}, { wordSeparators: '' }, { wordSeparators: undefined }, { wordSeparators: null }, { wordSeparators: 42 }]) {
        const options = buildOptions(config);
        assert.equal('wordSeparator' in options, false, `config ${JSON.stringify(config)} must not pin a separator copy`);
    }
});

test('_buildTerminalOptions：配置非空字符串时按原样传递 wordSeparator', () => {
    assert.equal(buildOptions({ wordSeparators: '/' }).wordSeparator, '/');
    assert.equal(buildOptions({ wordSeparators: ANY_NON_EMPTY }).wordSeparator, ANY_NON_EMPTY);
});

// -- saveTerminal persists and live-applies to open terminals -------------

test('saveTerminal：输入分隔符落盘并热应用到标签页与分栏终端', async () => {
    const tabTerm = mkTerm(), paneTerm = mkTerm();
    const tab = { term: tabTerm, splitRoot: null };
    const splitTab = {
        term: null,
        splitRoot: {
            orientation: 'h',
            ratios: [1],
            children: [{ id: 'pane-1', term: paneTerm }],
        },
    };
    const vm1 = loadSettingsVm({ tabs: [tab, splitTab] });
    vm1.doc.getElementById('set-word-separators').value = ' /:';
    await vm1.context.saveTerminal();
    // Persisted payload carries the raw string.
    assert.equal(vm1.terminalPayload().wordSeparators, ' /:');
    assert.equal(vm1.context._settingsConfig.wordSeparators, ' /:');
    // Live terminals received the option (effective on the next double-click:
    // the vendored selection model reads rawOptions.wordSeparator at click time).
    assert.equal(tabTerm.options.wordSeparator, ' /:');
    assert.equal(paneTerm.options.wordSeparator, ' /:');
});

test('saveTerminal：清空输入落盘空串并向终端赋空串（由 xterm 清洗回内置默认）', async () => {
    const tabTerm = mkTerm();
    const vm1 = loadSettingsVm({ tabs: [{ term: tabTerm, splitRoot: null }] });
    vm1.context._settingsConfig = { wordSeparators: ' /:' };
    vm1.doc.getElementById('set-word-separators').value = '';
    await vm1.context.saveTerminal();
    assert.equal(vm1.terminalPayload().wordSeparators, '');
    // The reset relies on the vendored option sanitizer: a falsy
    // wordSeparator is replaced by xterm's own DEFAULT_OPTIONS value, so the
    // app never hardcodes a copy of the default.
    assert.equal(tabTerm.options.wordSeparator, '');
});

test('saveTerminal：设置页输入缺失时不报错（与其他文本输入一致回退空串）', async () => {
    // saveTerminal only runs from the settings page, where the input exists;
    // this guards the defensive ?. path. Like set-startup-dir and friends,
    // a missing element falls back to '' rather than throwing.
    const vm1 = loadSettingsVm({ tabs: [] });
    vm1.doc.getElementById('set-word-separators').remove();
    await vm1.context.saveTerminal();
    assert.equal(vm1.terminalPayload().wordSeparators, '');
    assert.equal(vm1.toasts.length, 0);
});

test('persistSettings：已配置的分隔符键随 save-terminal-settings 载荷下发', async () => {
    const vm1 = loadSettingsVm({ tabs: [] });
    vm1.context._settingsConfig = { wordSeparators: '/' };
    await vm1.context.persistSettings();
    assert.equal(vm1.terminalPayload().wordSeparators, '/');
});

// -- loadSettingsIntoForm reflects the config into the input --------------

test('loadSettingsIntoForm：已配置分隔符回显到输入框', () => {
    const vm1 = loadSettingsVm({ tabs: [] });
    vm1.context._settingsConfig = { wordSeparators: ' /:' };
    vm1.context.loadSettingsIntoForm();
    assert.equal(vm1.doc.getElementById('set-word-separators').value, ' /:');
});

test('loadSettingsIntoForm：未配置或空串回显为空（表示使用默认）', () => {
    const vm1 = loadSettingsVm({ tabs: [] });
    vm1.context._settingsConfig = {};
    vm1.context.loadSettingsIntoForm();
    assert.equal(vm1.doc.getElementById('set-word-separators').value, '');
    vm1.context._settingsConfig = { wordSeparators: '' };
    vm1.context.loadSettingsIntoForm();
    assert.equal(vm1.doc.getElementById('set-word-separators').value, '');
});
