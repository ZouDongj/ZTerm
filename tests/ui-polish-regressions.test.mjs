// Permanent regressions for PR 2 UI polish:
// 1. Legible true-duotone icons (terminal/server and all DUOTONE_ICONS entries).
// 2. Unified left blue accent bar on hover & selected across .ss-row and .v3-item.
// 3. Session selector & template picker search-to-list breathing room + scrollTop reset.
// 4. About page version formatting (no Electron/xterm.js/russh double prefix) & rich-text stub cleanup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { loadSshVm } from './helpers/manager-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const read = (f) => readFileSync(path.join(root, f), 'utf8');
const require = createRequire(import.meta.url);

const css = read('src/renderer/app.css');
const html = read('src/renderer.html');
const shortcutsSrc = read('src/renderer/shortcuts.js');
const settingsSrc = read('src/renderer/settings.js');
const mainSrc = read('src/renderer/main.js');
const splitSrc = read('src/renderer/split.js');
const terminalSrc = read('src/renderer/terminal.js');
const utilsSrc = read('src/renderer/utils.js');
const e2eCheckSrc = read('scripts/e2e-check.mjs');
const { iconSvg, DUOTONE_ICONS } = require('../src/renderer/icons.js');
const SshDisplay = require('../src/renderer/ssh-display.js');

const ruleBody = (selector, source = css) => {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (let m; (m = re.exec(stripped)); ) {
        const rawSel = m[1].trim();
        if (rawSel === selector || rawSel.split(',').map(s => s.trim()).includes(selector)) {
            return m[2];
        }
    }
    assert.fail(`CSS rule not found: ${selector}`);
};

// ── 1. DUOTONE_ICONS legibility ──

test('terminal and server duotone icons render translucent tint plates with crisp full-opacity interior glyphs', () => {
    const term19 = iconSvg('terminal', 19);
    assert.ok(term19.includes('fill-opacity=".16"'), 'terminal bezel carries 16% fill tint');
    assert.ok(term19.includes('stroke="currentColor" stroke-width="1.65"'), 'terminal bezel carries crisp outline');
    assert.ok(term19.includes('stroke-width="1.9"'), 'terminal prompt >_ renders at full-opacity stroke-width 1.9');
    assert.ok(!/\bopacity="\.2/.test(term19), 'terminal prompt never drops to low alpha over a solid base');

    const srv19 = iconSvg('server', 19);
    const srv21 = iconSvg('server', 21);
    assert.ok(srv19.includes('width="19"') && srv21.includes('width="21"'));
    assert.equal((srv19.match(/<rect\b[^>]*fill-opacity="\.16"/g) || []).length, 2, 'server renders two tinted rack bays');
    assert.equal((srv19.match(/<circle\b/g) || []).length, 2, 'server renders two full-opacity LED dots');
    assert.ok(srv19.includes('stroke-width="1.7"'), 'server renders full-opacity vent bars');
    assert.ok(!/\bopacity="\.2/.test(srv19), 'server interior details never use low alpha');

    // Every exported duotone icon stays well-formed at 14px, 16px, 19px, and 24px.
    for (const name of Object.keys(DUOTONE_ICONS)) {
        for (const size of [14, 16, 19, 24]) {
            const svg = iconSvg(name, size);
            assert.ok(svg.startsWith(`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" stroke="none">`), `${name}@${size}`);
            assert.ok(svg.endsWith('</svg>'), `${name}@${size} closed`);
        }
    }
});

// ── 2. Unified left blue accent bar on hover & selected ──

test('ss-row and v3-item restore the unified 3px left accent bar for hover and selected while keeping neutral fills', () => {
    for (const [cls, selAttr, height] of [
        ['.ss-row', '[aria-selected=true]', '24px'],
        ['.v3-item', '[data-selected]', '20px'],
    ]) {
        const baseRow = ruleBody(cls);
        assert.ok(baseRow.includes(`--accent-bar-h:${height}`), `${cls} sets --accent-bar-h to ${height}`);

        const baseBar = ruleBody(`${cls}::before`);
        assert.ok(baseBar.includes('content:""'), `${cls}::before renders bar`);
        assert.ok(baseBar.includes('position:absolute'), `${cls}::before positions absolutely`);
        assert.ok(baseBar.includes('left:2px'), `${cls}::before aligns with ssh-mgr-row left offset`);
        assert.ok(baseBar.includes('top:50%') && baseBar.includes('translate:0 -50%'), `${cls}::before centers vertically`);
        assert.ok(baseBar.includes('width:3px'), `${cls}::before uses 3px width`);
        assert.ok(baseBar.includes('height:var(--accent-bar-h)'), `${cls}::before consumes --accent-bar-h`);
        assert.ok(baseBar.includes('border-radius:2px'), `${cls}::before uses 2px radius`);
        assert.ok(baseBar.includes('background:rgb(var(--accent-rgb))'), `${cls}::before uses accent color`);
        assert.ok(baseBar.includes('opacity:0') && baseBar.includes('scale:1 .4'), `${cls}::before starts collapsed and hidden`);
        assert.ok(baseBar.includes('pointer-events:none'), `${cls}::before does not intercept pointer events`);
        assert.match(baseBar, /transition:opacity \.1s ease-out,scale \.1s ease-out/, `${cls}::before animates opacity and scale`);

        const hoverRow = ruleBody(`${cls}:hover:not(${selAttr})`);
        assert.ok(hoverRow.includes('background:var(--fill-hover)'), `${cls} keeps neutral hover fill`);
        const hoverBar = ruleBody(`${cls}:hover:not(${selAttr})::before`);
        assert.ok(hoverBar.includes('opacity:.55') && hoverBar.includes('scale:1 .85'), `${cls} hover reveals preview accent bar`);

        const selRow = ruleBody(`${cls}${selAttr}`);
        assert.ok(selRow.includes('background:rgba(255,255,255,.075)'), `${cls} keeps neutral 7.5% selected fill`);
        const selBar = ruleBody(`${cls}${selAttr}::before`);
        assert.ok(selBar.includes('opacity:.95') && selBar.includes('scale:1 1'), `${cls} selected shows full crisp accent bar`);
    }
    assert.equal(ruleBody('.v3-item::before'), ruleBody('.ss-row::before'), 'base accent-bar rule is consolidated');
    assert.equal(
        ruleBody('.v3-item:hover:not([data-selected])::before'),
        ruleBody('.ss-row:hover:not([aria-selected=true])::before'),
        'hover accent-bar rule is consolidated',
    );
    assert.equal(
        ruleBody('.v3-item[data-selected]::before'),
        ruleBody('.ss-row[aria-selected=true]::before'),
        'selected accent-bar rule is consolidated',
    );

    // Reduced-motion & in-app no-animations guardrails cover body-level overlays
    // (such as #overlay-sessions and #overlay-ssh-template outside .window) as
    // well as .window descendants, while preserving IME & progress-ring invariants.
    assert.match(
        css,
        /\.window\.no-animations \*::before[\s\S]*?body\.no-animations \*::before[\s\S]*?body\.reduced-motion \*::before[\s\S]*?transition:none!important;animation:none!important/,
        'app.css disables ::before transitions for .window.no-animations, body.no-animations, and body.reduced-motion',
    );
    const utilsIdx = html.indexOf('renderer/utils.js');
    const settingsIdx = html.indexOf('renderer/settings.js');
    const mainIdx = html.indexOf('renderer/main.js');
    assert.ok(utilsIdx > 0 && utilsIdx < settingsIdx && utilsIdx < mainIdx,
        'renderer.html loads utils.js before settings.js and main.js');
    assert.match(
        settingsSrc,
        /\bapplyNoAnimationsClass\(animations\);/,
        'saveAppearance delegates no-animations syncing to shared applyNoAnimationsClass helper',
    );
    assert.match(
        mainSrc,
        /\bapplyNoAnimationsClass\(_settingsConfig\.animations\);/,
        'startup delegates no-animations syncing to shared applyNoAnimationsClass helper',
    );
    assert.ok(ruleBody('.xterm .xterm-helper-textarea,.xterm .composition-view').includes('transition:none'));
    assert.equal(
        (css.match(/^progress\.transfer-progress-ring::(-webkit-progress-bar|-webkit-progress-value|-moz-progress-bar|slider-fill)\{/gm) || []).length,
        4,
        'all four vendor progress pseudo selectors remain standalone unbundled rules',
    );
    assert.ok(!e2eCheckSrc.includes("barContent !== 'none'"), 'e2e-check.mjs matches restored left accent bar contract');
});

test('applyNoAnimationsClass and saveAppearance mirror no-animations onto both .window and document.body', () => {
    const applyNoAnimFn = utilsSrc.match(/function applyNoAnimationsClass\([\s\S]*?\n\}/)?.[0];
    const saveAppFn = settingsSrc.match(/function saveAppearance\(\) \{[\s\S]*?\n\}/)?.[0];
    const getToggleFn = splitSrc.match(/function getToggle\([\s\S]*?\n\}/)?.[0];
    assert.ok(applyNoAnimFn && saveAppFn && getToggleFn, 'applyNoAnimationsClass, saveAppearance, and getToggle found');

    const mkClassList = () => {
        const set = new Set();
        return {
            toggle(name, force) {
                const next = force === undefined ? !set.has(name) : !!force;
                if (next) set.add(name);
                else set.delete(name);
                return next;
            },
            contains(name) { return set.has(name); },
        };
    };
    const winEl = { classList: mkClassList() };
    const bodyEl = { classList: mkClassList() };
    const animToggle = { classList: mkClassList() };

    const ctx = {
        _settingsConfig: { fontFamily: 'monospace', lineHeight: 1.125, accentColor: '#61afef' },
        TabManager: { tabs: [], render() {} },
        document: {
            body: bodyEl,
            querySelector: (sel) => (sel === '.window' ? winEl : null),
            getElementById: (id) => {
                if (id === 'toggle-animations') return animToggle;
                if (id === 'set-line-height') return { value: '1.125' };
                if (id === 'set-accent') return { value: '#61afef' };
                return null;
            },
        },
        _fontSelectValue: (_id, fb) => fb || '',
        _clampFontWeight: (v, d) => v || d,
        _normalizeFontFamily: (f) => f || '',
        updateAccentDot() {},
        persistSettings() { return Promise.resolve(); },
        applyUiFont() {},
        _updateNfMonoHint() {},
        applyChromeFlags() {},
        applyTerminalScheme() {},
        showToast() {},
    };
    vm.createContext(ctx);
    vm.runInContext(`${applyNoAnimFn}\n${getToggleFn}\n${saveAppFn}`, ctx);

    // Direct applyNoAnimationsClass behavior: false adds, true / undefined remove, explicit doc overrides global document.
    ctx.applyNoAnimationsClass(false);
    assert.equal(winEl.classList.contains('no-animations'), true);
    assert.equal(bodyEl.classList.contains('no-animations'), true);
    ctx.applyNoAnimationsClass(true);
    assert.equal(winEl.classList.contains('no-animations'), false);
    assert.equal(bodyEl.classList.contains('no-animations'), false);
    ctx.applyNoAnimationsClass(false);
    ctx.applyNoAnimationsClass(undefined);
    assert.equal(winEl.classList.contains('no-animations'), false);
    assert.equal(bodyEl.classList.contains('no-animations'), false);

    const otherWin = { classList: mkClassList() };
    const otherBody = { classList: mkClassList() };
    const otherDoc = { body: otherBody, querySelector: (sel) => (sel === '.window' ? otherWin : null) };
    ctx.applyNoAnimationsClass(false, otherDoc);
    assert.equal(otherWin.classList.contains('no-animations'), true);
    assert.equal(otherBody.classList.contains('no-animations'), true);
    assert.equal(winEl.classList.contains('no-animations'), false, 'explicit doc does not mutate global document');
    assert.doesNotThrow(() => ctx.applyNoAnimationsClass(false, null));
    assert.doesNotThrow(() => ctx.applyNoAnimationsClass(false, {}));

    // Animations toggle OFF -> both .window and document.body get no-animations.
    ctx.saveAppearance();
    assert.equal(winEl.classList.contains('no-animations'), true);
    assert.equal(bodyEl.classList.contains('no-animations'), true);

    // Animations toggle ON -> both remove no-animations.
    animToggle.classList.toggle('on', true);
    ctx.saveAppearance();
    assert.equal(winEl.classList.contains('no-animations'), false);
    assert.equal(bodyEl.classList.contains('no-animations'), false);

    // Missing document.body or minimal { style: {} } body stays safe for VM harnesses.
    ctx.document.body = { style: {} };
    assert.doesNotThrow(() => ctx.saveAppearance());
    ctx.document.body = null;
    assert.doesNotThrow(() => ctx.saveAppearance());
});

// ── 3. Search-to-list breathing room & scrollTop reset ──

test('ss-search and ss-results keep 10px resting gap with 6px scroll clearance at default and narrow viewports', () => {
    assert.ok(ruleBody('.ss-search').includes('margin:0 16px 6px'), 'default .ss-search adds 6px bottom breathing margin');
    assert.ok(ruleBody('.ss-results').includes('padding:4px 10px 12px 16px'), 'default .ss-results uses 4px top padding (6 + 4 = 10px)');

    const narrowMatch = css.match(/@media\(max-width:560px\)\{([\s\S]*?)\n\}/);
    assert.ok(narrowMatch, 'narrow @media(max-width:560px) block found');
    const narrowCss = narrowMatch[1];
    assert.ok(ruleBody('.ss-search', narrowCss).includes('margin:0 15px 6px'), 'narrow .ss-search keeps 6px bottom margin');
    assert.ok(ruleBody('.ss-results', narrowCss).includes('padding:4px 9px 12px 15px'), 'narrow .ss-results keeps 4px top padding');
});

test('openSessionSelector resets scrollTop and syncs selection after openOverlay makes the list visible', () => {
    const ctx = loadSshVm();
    const events = [];
    const list = ctx.document.getElementById('sessions-list');
    const search = ctx.document.getElementById('sessions-search');
    search.removeAttribute = () => {};

    const rows = [
        { id: 'sess-opt-local_pwsh', dataset: { id: 'local_pwsh' } },
        { id: 'sess-opt-local_bash', dataset: { id: 'local_bash' } },
    ].map(r => {
        const attrs = new Map();
        return {
            ...r,
            setAttribute(k, v) { attrs.set(k, String(v)); },
            getAttribute(k) { return attrs.get(k) || null; },
            scrollIntoView(opts) {
                events.push({
                    step: 'scrollIntoView',
                    id: r.dataset.id,
                    overlayOpen: ctx.document.getElementById('overlay-sessions').classList.contains('open'),
                    scrollTop: list.scrollTop,
                    block: opts && opts.block,
                });
            },
        };
    });

    const origQsa = list.querySelectorAll.bind(list);
    list.querySelectorAll = (sel) => (sel === '.ss-row' ? rows : origQsa(sel));
    list.scrollTop = 240;

    const origOpenOverlay = ctx.openOverlay;
    ctx.openOverlay = (id) => {
        events.push({
            step: 'openOverlay',
            id,
            selectedAtOpen: rows[1].getAttribute('aria-selected'),
            activeDescendantAtOpen: search.getAttribute('aria-activedescendant'),
        });
        origOpenOverlay(id);
    };

    ctx.TabManager.profiles = [
        { id: 'pwsh', name: 'PowerShell', type: 'local', command: 'pwsh.exe', args: [] },
        { id: 'bash', name: 'Git Bash', type: 'local', command: 'bash.exe', args: [] },
    ];
    ctx._settingsConfig.defaultShell = 'bash';
    ctx.buildSessionItems = () => [
        { id: 'local_pwsh', type: 'local', name: 'PowerShell', detail: 'pwsh.exe' },
        { id: 'local_bash', type: 'local', name: 'Git Bash', detail: 'bash.exe' },
    ];
    ctx.filterSessionItems = (items) => items;

    ctx.openSessionSelector();

    assert.equal(list.scrollTop, 0, 'stale scrollTop from prior visit is reset to 0');
    assert.equal(events.length, 2, 'openOverlay and scrollIntoView both ran');
    assert.deepEqual(events[0], {
        step: 'openOverlay',
        id: 'overlay-sessions',
        selectedAtOpen: 'true',
        activeDescendantAtOpen: 'sess-opt-local_bash',
    });
    assert.deepEqual(events[1], {
        step: 'scrollIntoView',
        id: 'local_bash',
        overlayOpen: true,
        scrollTop: 0,
        block: 'nearest',
    });
    assert.equal(rows[1].getAttribute('aria-selected'), 'true');
});

test('openSSHTemplatePicker resets scrollTop and syncs selection after openOverlay makes the list visible', () => {
    const ctx = loadSshVm();
    const events = [];
    const list = ctx.document.getElementById('ssh-template-list');
    const search = ctx.document.getElementById('ssh-template-search');
    search.removeAttribute = () => {};

    const attrs = new Map();
    const row = {
        id: 'ssh-tpl-opt-ssh_p1',
        dataset: { id: 'ssh_p1' },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) || null; },
        scrollIntoView(opts) {
            events.push({
                step: 'scrollIntoView',
                overlayOpen: ctx.document.getElementById('overlay-ssh-template').classList.contains('open'),
                scrollTop: list.scrollTop,
                block: opts && opts.block,
            });
        },
    };
    const origQsa = list.querySelectorAll.bind(list);
    list.querySelectorAll = (sel) => (sel === '.ss-row' ? [row] : origQsa(sel));
    list.scrollTop = 180;

    const origOpenOverlay = ctx.openOverlay;
    ctx.openOverlay = (id) => {
        events.push({
            step: 'openOverlay',
            id,
            selectedAtOpen: row.getAttribute('aria-selected'),
            activeDescendantAtOpen: search.getAttribute('aria-activedescendant'),
        });
        origOpenOverlay(id);
    };

    ctx.SshDisplay = SshDisplay;
    ctx.TabManager.sshProfiles = [{ id: 'p1', name: 'Prod', host: '10.0.0.1', port: 22, username: 'ops' }];
    ctx.buildSessionItems = (_local, ssh) => ssh.map(p => ({ id: 'ssh_' + p.id, type: 'ssh', sshProfile: p }));
    ctx.filterSessionItems = (items) => items;

    ctx.openSSHTemplatePicker(null);

    assert.equal(list.scrollTop, 0, 'template picker resets stale scrollTop to 0');
    assert.deepEqual(events, [
        {
            step: 'openOverlay',
            id: 'overlay-ssh-template',
            selectedAtOpen: 'true',
            activeDescendantAtOpen: 'ssh-tpl-opt-ssh_p1',
        },
        { step: 'scrollIntoView', overlayOpen: true, scrollTop: 0, block: 'nearest' },
    ]);
});

// ── 4. About info formatting & rich-text copy stub cleanup ──

test('loadAboutInfo formats Tauri backend metadata without duplicate prefixes or legacy Electron/node-pty labels', async () => {
    const fnMatch = shortcutsSrc.match(/async function loadAboutInfo\(\) \{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'loadAboutInfo found in shortcuts.js');

    const runWithPayload = async (payload) => {
        const nodes = Object.fromEntries(
            ['about-ver', 'about-fw', 'about-engine', 'about-ssh'].map(id => [id, { textContent: '', style: {} }]),
        );
        const ctx = {
            window: {},
            document: { getElementById: (id) => nodes[id] || null },
            ipcRenderer: { invoke: async (ch) => (ch === 'get-about-info' ? payload : null) },
            _stopUpdatePoll() {},
            _syncUpdateCardFromState() {},
        };
        vm.createContext(ctx);
        vm.runInContext(fnMatch[0], ctx, { filename: 'shortcuts.js (loadAboutInfo)' });
        await ctx.loadAboutInfo();
        return Object.fromEntries(Object.entries(nodes).map(([k, v]) => [k, v.textContent]));
    };

    const tauriValues = await runWithPayload({
        version: '1.2.6-dev.3',
        electron: 'Tauri 2',
        xterm: 'xterm.js',
        russh: 'russh 0.60',
    });
    assert.deepEqual(tauriValues, {
        'about-ver': '版本 1.2.6-dev.3',
        'about-fw': 'Tauri 2',
        'about-engine': 'xterm.js + portable-pty',
        'about-ssh': 'russh 0.60',
    });

    const fallbackValues = await runWithPayload({});
    assert.deepEqual(fallbackValues, {
        'about-ver': '版本 ?',
        'about-fw': 'Tauri 2',
        'about-engine': 'xterm.js + portable-pty',
        'about-ssh': 'russh',
    });
});

test('rich-text copy stub is removed from UI/utils while legacy configs remain null-safe and never flip richTextCopy true', () => {
    assert.ok(!html.includes('id="toggle-richtext"'), 'unimplemented #toggle-richtext row removed from renderer.html');
    assert.ok(!utilsSrc.includes('function _ansiToHtml'), 'unused _ansiToHtml stub removed from utils.js');
    assert.ok(!terminalSrc.includes('_ansiToHtml'), 'terminal.js selection auto-copy no longer invokes _ansiToHtml stub');

    // Run real loadSettingsIntoForm, saveTerminal, and getToggle/setToggle with a
    // legacy config containing richTextCopy: true and no #toggle-richtext node.
    const loadFn = settingsSrc.match(/function loadSettingsIntoForm\(\) \{[\s\S]*?\n\}/)?.[0];
    const saveFn = settingsSrc.match(/function saveTerminal\(\) \{[\s\S]*?\n\}/)?.[0];
    const setToggleFn = splitSrc.match(/function setToggle\([\s\S]*?\n\}/)?.[0];
    const getToggleFn = splitSrc.match(/function getToggle\([\s\S]*?\n\}/)?.[0];
    assert.ok(loadFn && saveFn && setToggleFn && getToggleFn, 'settings/toggle helpers found');

    const elements = new Map();
    const mkInput = (value = '') => ({ value, style: {}, innerHTML: '', appendChild() {} });
    const mkToggle = (on = false) => {
        const cls = new Set(on ? ['on'] : []);
        return {
            classList: {
                toggle(name, force) {
                    const next = force === undefined ? !cls.has(name) : !!force;
                    if (next) cls.add(name);
                    else cls.delete(name);
                    return next;
                },
                contains(name) { return cls.has(name); },
            },
        };
    };
    elements.set('set-cursor', mkInput('bar'));
    elements.set('set-scrollback', mkInput('10000'));
    elements.set('set-bell', mkInput('off'));
    elements.set('set-blink', mkInput('on'));
    elements.set('set-word-separators', mkInput(''));
    elements.set('toggle-autocopy', mkToggle(true));
    elements.set('toggle-rightclick', mkToggle(true));
    elements.set('toggle-smartcopy', mkToggle(true));
    elements.set('toggle-osc52', mkToggle(true));
    elements.set('toggle-restore-local', mkToggle(false));
    // Deliberately absent: 'toggle-richtext'

    let persisted = 0;
    const ctx = {
        _settingsConfig: { richTextCopy: true, scrollback: 10000 },
        TabManager: { profiles: [], tabs: [] },
        document: {
            getElementById: (id) => elements.get(id) || null,
            createElement: () => ({ value: '', textContent: '', className: '', appendChild() {} }),
        },
        _normalizeWordSeparators: (v) => String(v || ''),
        getDefaultLocalProfile: () => ({ id: 'powershell' }),
        populateTerminalSchemeSelect() {},
        updateAccentDot() {},
        renderAccentSwatches() {},
        populateFontList() {},
        convertSelects() {},
        setTimeout() {},
        showToast() {},
        persistSettings() { persisted++; return Promise.resolve(); },
    };
    vm.createContext(ctx);
    vm.runInContext(`${setToggleFn}\n${getToggleFn}\n${loadFn}\n${saveFn}`, ctx);

    // Confirm getToggle's missing-element default really is true (the trap saveTerminal guards against).
    assert.equal(ctx.getToggle('toggle-richtext'), true);

    assert.doesNotThrow(() => ctx.loadSettingsIntoForm(), 'loadSettingsIntoForm handles legacy richTextCopy cleanly');
    ctx.saveTerminal();
    assert.equal(persisted, 1, 'saveTerminal persists cleanly');
    assert.equal(ctx._settingsConfig.richTextCopy, false, 'saveTerminal resets richTextCopy to false instead of inheriting getToggle default true');
});
