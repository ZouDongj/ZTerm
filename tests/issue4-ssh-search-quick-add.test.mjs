// Issue #4: SSH manager search quick-add on Enter when no profile matches.
// Exercises both the pure parser/counter in ssh-display.js and the real
// ssh-display.js + ssh.js interaction in the manager VM.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkDoc, mkEvt } from './helpers/manager-vm.mjs';

const require = createRequire(import.meta.url);
const {
    countMatchingSshProfiles,
    parseSshSearchPrefill,
    sshDisplayModel,
    sshProfileMatches,
} = require('../src/renderer/ssh-display.js');

const sshDisplaySrc = readFileSync(new URL('../src/renderer/ssh-display.js', import.meta.url), 'utf8');
const sshSrc = readFileSync(new URL('../src/renderer/ssh.js', import.meta.url), 'utf8');

// Build a VM where both [data-ssh-search] inputs are already in the DOM BEFORE
// ssh.js evaluates, so bindSSHManagerDelegation()'s startup IIFE runs unmodified
// and openOverlay invokes closeAllOverlays() for faithful overlay mutual exclusion.
function loadRealSshManagerVm() {
    const doc = mkDoc();
    const origQsa = doc.querySelectorAll;
    const origQs = doc.querySelector;

    function findAttr(root, attr, val) {
        const out = [];
        const walk = node => {
            node.children.forEach(c => {
                const got = c.getAttribute ? c.getAttribute(attr) : null;
                if (got !== null && (val === null || got === val)) out.push(c);
                walk(c);
            });
        };
        walk(root);
        return out;
    }

    doc.querySelectorAll = sel => {
        const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(sel);
        if (m) return findAttr(doc.body, m[1], m[2] === undefined ? null : m[2]);
        return origQsa(sel);
    };
    doc.querySelector = sel => {
        const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(sel);
        if (m) return findAttr(doc.body, m[1], m[2] === undefined ? null : m[2])[0] || null;
        return origQs(sel);
    };
    doc.removeEventListener = () => {};

    // Stage both SSH search inputs BEFORE ssh.js loads (same order as renderer.html).
    const overlaySearch = doc.createElement('input');
    overlaySearch.setAttribute('id', 'ssh-manager-search');
    overlaySearch.setAttribute('type', 'search');
    overlaySearch.setAttribute('data-ssh-search', 'ssh-manager-list');
    doc.body.appendChild(overlaySearch);

    const settingsSearch = doc.createElement('input');
    settingsSearch.setAttribute('type', 'search');
    settingsSearch.setAttribute('data-ssh-search', 'settings-ssh-list');
    doc.body.appendChild(settingsSearch);

    const sends = [];
    const toasts = [];
    const openedOverlays = [];
    const timers = new Map();
    let seq = 0;
    let now = 0;
    let convertSelectsCalls = 0;

    const ctx = {
        console,
        setTimeout: (fn, ms = 0) => {
            const id = ++seq;
            timers.set(id, { id, fn, at: now + (Number(ms) || 0) });
            return id;
        },
        clearTimeout: id => timers.delete(id),
        requestAnimationFrame: fn => { fn(); return 0; },
        addEventListener() {},
        removeEventListener() {},
        document: doc,
        ipcRenderer: {
            send: (cmd, payload) => sends.push({ cmd, payload }),
            once() {},
            on() {},
            removeListener() {},
            invoke: () => new Promise(() => {}),
        },
        TabManager: { profiles: [], sshProfiles: [], getActive: () => null },
        Icons: { iconSvg: () => 'svg' },
        escHtml: s => String(s),
        escAttr: s => String(s),
        showToast: (msg, isError) => toasts.push({ msg, isError: !!isError }),
        _settingsConfig: {},
        renderSSHManagerInSettings() {},
        closeAllOverlays() {
            ctx.__overlayCloseCalls++;
            doc.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open'));
        },
        openOverlay(id) {
            ctx.closeAllOverlays();
            openedOverlays.push(id);
            const el = doc.getElementById(id);
            if (el) el.classList.add('overlay', 'open');
        },
        closeOverlay(id) {
            const el = doc.getElementById(id);
            if (el) el.classList.remove('open');
        },
        convertSelects() { convertSelectsCalls++; },
        __sends: sends,
        __toasts: toasts,
        __openedOverlays: openedOverlays,
        __overlayCloseCalls: 0,
        __convertSelectsCalls: () => convertSelectsCalls,
        __advance(ms) {
            const target = now + ms;
            for (;;) {
                const due = [...timers.values()]
                    .filter(t => t.at <= target)
                    .sort((a, b) => a.at - b.at || a.id - b.id);
                if (!due.length) break;
                timers.delete(due[0].id);
                if (due[0].at > now) now = due[0].at;
                due[0].fn();
            }
            now = target;
        },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;

    vm.createContext(ctx);
    vm.runInContext(sshDisplaySrc, ctx, { filename: 'ssh-display.js' });
    vm.runInContext(sshSrc, ctx, { filename: 'ssh.js' });

    return { ctx, overlaySearch, settingsSearch };
}

// ── Pure parser: parseSshSearchPrefill ──

test('parseSshSearchPrefill: plain IPv4, IPv4:port, user@IPv4, user@IPv4:port', () => {
    assert.deepEqual(parseSshSearchPrefill('192.168.1.10'), {
        host: '192.168.1.10', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('192.168.1.10:2222'), {
        host: '192.168.1.10', user: '', port: '2222',
    });
    assert.deepEqual(parseSshSearchPrefill('192.168.1.10:1'), {
        host: '192.168.1.10', user: '', port: '1',
    });
    assert.deepEqual(parseSshSearchPrefill('192.168.1.10:65535'), {
        host: '192.168.1.10', user: '', port: '65535',
    });
    assert.deepEqual(parseSshSearchPrefill('root@192.168.1.10'), {
        host: '192.168.1.10', user: 'root', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('deploy@10.20.30.40:2200'), {
        host: '10.20.30.40', user: 'deploy', port: '2200',
    });
});

test('parseSshSearchPrefill: hostname, hostname:port, and UPN username', () => {
    assert.deepEqual(parseSshSearchPrefill('prod-web-01.internal'), {
        host: 'prod-web-01.internal', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('Prod-Web-01.Internal:2222'), {
        host: 'Prod-Web-01.Internal', user: '', port: '2222',
    });
    assert.deepEqual(parseSshSearchPrefill('alice@corp@bastion.example.com:2200'), {
        host: 'bastion.example.com', user: 'alice@corp', port: '2200',
    });
});

test('parseSshSearchPrefill: bare IPv6 and bracketed IPv6 with optional user and port', () => {
    assert.deepEqual(parseSshSearchPrefill('2001:db8::1'), {
        host: '2001:db8::1', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('fe80::1'), {
        host: 'fe80::1', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('::1'), {
        host: '::1', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('root@2001:db8::1'), {
        host: '2001:db8::1', user: 'root', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('[::1]:2222'), {
        host: '::1', user: '', port: '2222',
    });
    assert.deepEqual(parseSshSearchPrefill('[2001:db8::1]'), {
        host: '2001:db8::1', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('fe80::1%eth0'), {
        host: 'fe80::1%eth0', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('[fe80::1%eth0]:22'), {
        host: 'fe80::1%eth0', user: '', port: '22',
    });
    assert.deepEqual(parseSshSearchPrefill('root@[2001:db8::1]:2200'), {
        host: '2001:db8::1', user: 'root', port: '2200',
    });
});

test('parseSshSearchPrefill: non-host Chinese plain queries return name-only prefill and never set host', () => {
    assert.deepEqual(parseSshSearchPrefill('生产'), {
        name: '生产', host: '', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('  生产  '), {
        name: '生产', host: '', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('生产-01'), {
        name: '生产-01', host: '', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('测试集群'), {
        name: '测试集群', host: '', user: '', port: '',
    });
});

test('parseSshSearchPrefill: unbracketed out-of-range or non-numeric ports never enter port', () => {
    assert.deepEqual(parseSshSearchPrefill('1.2.3.4:99999'), {
        host: '1.2.3.4:99999', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('1.2.3.4:0'), {
        host: '1.2.3.4:0', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('1.2.3.4:65536'), {
        host: '1.2.3.4:65536', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('1.2.3.4:abc'), {
        host: '1.2.3.4:abc', user: '', port: '',
    });
});

test('parseSshSearchPrefill: rejects empty, multi-word, malformed @, and malformed bracketed inputs', () => {
    const rejected = [
        '',
        '   \t\n  ',
        null,
        undefined,
        'prod server',
        'foo bar',
        'root@192.168.1.10 extra',
        'root@',
        '@',
        '@192.168.1.10',
        '@192.168.1.10:2222',
        'user name@192.168.1.10',
        '[]',
        '[  ]:22',
        '[]:99999',
        '[]:abc',
        '[]:',
        '[2001:db8::1',
        '[foo bar]',
        '[::1]:99999',
        '[::1]:0',
        '[::1]:abc',
        '[::1]extra',
        'root@生产',
        '[生产]',
        '[生产]:22',
        '生产:22',
        '生产:2222',
        '生产 服务器',
        '///',
        '???',
        '!@#$',
        '---',
        '...',
        ':::',
        '___',
        '%%%',
        '.',
        '-',
        ':',
        '_',
        '%',
        'root@---',
        '[...]:22',
        '---:22',
    ];
    for (const input of rejected) {
        assert.equal(parseSshSearchPrefill(input), null, `expected null for ${JSON.stringify(input)}`);
    }
    // Outer whitespace around valid targets still trims cleanly.
    assert.deepEqual(parseSshSearchPrefill('  192.168.1.50  '), {
        host: '192.168.1.50', user: '', port: '',
    });
    assert.deepEqual(parseSshSearchPrefill('  root@ 192.168.1.50:2222  '), {
        host: '192.168.1.50', user: 'root', port: '2222',
    });
});

test('countMatchingSshProfiles reuses sshProfileMatches across all fields', () => {
    const profiles = [
        { id: '1', name: 'Prod', host: '10.0.0.1', username: 'ops', port: 22, group: 'Production' },
        { id: '2', name: 'Staging', host: '10.0.0.2', username: 'deploy', port: 2222, group: 'Stage' },
    ];
    assert.equal(countMatchingSshProfiles(profiles, '10.0.0.1'), 1);
    assert.equal(countMatchingSshProfiles(profiles, '10.0.0.'), 2);
    assert.equal(countMatchingSshProfiles(profiles, '2222'), 1);
    assert.equal(countMatchingSshProfiles(profiles, '192.168.99.99'), 0);
    assert.equal(countMatchingSshProfiles([], '192.168.99.99'), 0);
    assert.equal(countMatchingSshProfiles(null, '192.168.99.99'), 0);
});

test('sshProfileMatches: structured endpoint matching for user@host, host:port, user@host:port, IPv6, UPN, and default port', () => {
    const pBasic = { id: '1', name: 'Prod', host: '10.0.0.1', username: 'root', port: 22 };
    assert.equal(sshProfileMatches(pBasic, 'root@10.0.0.1'), true);
    assert.equal(sshProfileMatches(pBasic, 'ROOT@10.0.0.1'), true);
    assert.equal(sshProfileMatches(pBasic, '10.0.0.1:22'), true);
    assert.equal(sshProfileMatches(pBasic, 'root@10.0.0.1:22'), true);
    assert.equal(sshProfileMatches(pBasic, '  ROOT@10.0.0.1:22  '), true);
    assert.equal(sshProfileMatches(pBasic, '10.0.0.1:2222'), false);
    assert.equal(sshProfileMatches(pBasic, 'admin@10.0.0.1'), false);
    assert.equal(sshProfileMatches(pBasic, 'admin@10.0.0.1:22'), false);

    // Default port omitted (effective port 22) matches explicit :22.
    const pDefaultPort = { id: '2', name: 'Default', host: '10.0.0.1', username: 'root' };
    assert.equal(sshProfileMatches(pDefaultPort, '10.0.0.1:22'), true);
    assert.equal(sshProfileMatches(pDefaultPort, 'root@10.0.0.1:22'), true);
    assert.equal(sshProfileMatches(pDefaultPort, '10.0.0.1:2222'), false);

    // Bracketed IPv6 query matches both bare ::1 and bracketed [::1] stored hosts.
    const pIpv6Bare = { id: '3', name: 'LoopBare', host: '::1', username: 'root', port: 22 };
    const pIpv6Bracket = { id: '4', name: 'LoopBracket', host: '[::1]', username: 'root', port: 22 };
    for (const p of [pIpv6Bare, pIpv6Bracket]) {
        assert.equal(sshProfileMatches(p, '[::1]:22'), true);
        assert.equal(sshProfileMatches(p, '[::1]'), true);
        assert.equal(sshProfileMatches(p, 'root@[::1]:22'), true);
        assert.equal(sshProfileMatches(p, 'root@::1'), true);
        assert.equal(sshProfileMatches(p, '[::1]:2222'), false);
    }

    // UPN username (contains '@').
    const pUpn = { id: '5', name: 'Corp', host: '10.0.0.1', username: 'alice@corp.local', port: 22 };
    assert.equal(sshProfileMatches(pUpn, 'alice@corp.local@10.0.0.1'), true);
    assert.equal(sshProfileMatches(pUpn, 'ALICE@CORP.LOCAL@10.0.0.1:22'), true);
    assert.equal(sshProfileMatches(pUpn, 'bob@corp.local@10.0.0.1'), false);

    // Structured matching requires exact host equality (no prefix collision with 10.0.0.10).
    const pTen = { id: '6', name: 'Ten', host: '10.0.0.10', username: 'root', port: 22 };
    assert.equal(sshProfileMatches(pTen, '10.0.0.1'), true, 'plain substring search still matches');
    assert.equal(sshProfileMatches(pTen, 'root@10.0.0.1'), false);
    assert.equal(sshProfileMatches(pTen, '10.0.0.1:22'), false);
    assert.equal(sshProfileMatches(pTen, 'root@10.0.0.1:22'), false);

    // countMatchingSshProfiles uses the same structured matching rules.
    assert.equal(countMatchingSshProfiles([pBasic, pTen], 'root@10.0.0.1'), 1);
    assert.equal(countMatchingSshProfiles([pTen], 'root@10.0.0.1'), 0);
    assert.equal(countMatchingSshProfiles([pIpv6Bare, pIpv6Bracket], '[::1]:22'), 2);
});

// ── VM integration: startup auto-binding + both SSH manager search inputs ──

for (const entry of [
    { label: 'SSH Manager overlay search', pick: s => s.overlaySearch, listId: 'ssh-manager-list' },
    { label: 'Settings SSH page search', pick: s => s.settingsSearch, listId: 'settings-ssh-list' },
]) {
    test(`${entry.label}: startup auto-bind opens add dialog with host+name prefilled and focuses username`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [
            { id: 'p1', name: 'Existing', host: '10.0.0.1', username: 'root', port: 22 },
        ];

        // Prove startup IIFE bound the listener without any manual bindSSHSearchQuickAdd() call.
        assert.equal((input._listeners.get('keydown') || []).length, 1);

        input.value = '192.168.50.12';
        const ev = mkEvt({ key: 'Enter' });
        input.dispatch('keydown', ev);
        ctx.__advance(200);

        assert.equal(ev.defaultPrevented, true, 'Enter default action prevented');
        assert.equal(ev.propagationStopped, true, 'Enter propagation stopped');
        assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit'], 'add modal opened');
        assert.equal(ctx.document.getElementById('ssh-edit-title').textContent, '添加 SSH 连接');
        assert.equal(ctx.document.getElementById('ssh-edit-name').value, '192.168.50.12');
        assert.equal(ctx.document.getElementById('ssh-edit-host').value, '192.168.50.12');
        assert.equal(ctx.document.getElementById('ssh-edit-user').value, '');
        assert.equal(ctx.document.getElementById('ssh-edit-port').value, '22');
        assert.equal(
            ctx.document.activeElement,
            ctx.document.getElementById('ssh-edit-user'),
            'focus moves to username when host is prefilled without user'
        );
    });

    test(`${entry.label}: no match + user@host:port + Enter prefills all fields and focuses password`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [
            { id: 'p1', name: 'Existing', host: '10.0.0.1', username: 'root', port: 22 },
        ];

        input.value = 'deploy@192.168.50.99:2222';
        const ev = mkEvt({ key: 'Enter' });
        input.dispatch('keydown', ev);
        ctx.__advance(200);

        assert.equal(ev.defaultPrevented, true);
        assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
        assert.equal(ctx.document.getElementById('ssh-edit-name').value, '192.168.50.99');
        assert.equal(ctx.document.getElementById('ssh-edit-host').value, '192.168.50.99');
        assert.equal(ctx.document.getElementById('ssh-edit-user').value, 'deploy');
        assert.equal(ctx.document.getElementById('ssh-edit-port').value, '2222');
        assert.equal(
            ctx.document.activeElement,
            ctx.document.getElementById('ssh-edit-password'),
            'focus moves to password when host and user are already prefilled'
        );
    });

    test(`${entry.label}: matching profile + Enter does not open add dialog`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [
            { id: 'p1', name: 'Prod', host: '192.168.1.10', username: 'root', port: 22 },
        ];

        input.value = '192.168.1.10';
        const ev = mkEvt({ key: 'Enter' });
        input.dispatch('keydown', ev);

        assert.equal(ev.defaultPrevented, false);
        assert.deepEqual(ctx.__openedOverlays, []);
    });

    test(`${entry.label}: empty, whitespace, or malformed query + Enter does not open add dialog`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [];

        for (const q of ['', '   \t  ', 'prod server', 'root@', '@192.168.1.10', '[2001:db8::1', '[]:99999', 'root@生产', '[生产]', '生产:22', '///', '---', '...', ':::', '___', '%%%', 'root@---', '[...]:22', '---:22']) {
            input.value = q;
            const ev = mkEvt({ key: 'Enter' });
            input.dispatch('keydown', ev);
            assert.equal(ev.defaultPrevented, false, `must ignore Enter for ${JSON.stringify(q)}`);
        }
        assert.deepEqual(ctx.__openedOverlays, []);
    });

    test(`${entry.label}: structured queries matching existing profiles render them and Enter does not open quick-add`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        const list = ctx.document.getElementById(entry.listId);
        ctx.TabManager.sshProfiles = [
            { id: 'p1', name: 'Prod', host: '10.0.0.1', username: 'root', port: 22 },
            { id: 'p2', name: 'DefaultPort', host: '10.0.0.2', username: 'ops' },
            { id: 'p3', name: 'LoopBare', host: '::1', username: 'root', port: 22 },
            { id: 'p4', name: 'LoopBracket', host: '[::1]', username: 'root', port: 22 },
            { id: 'p5', name: 'Corp', host: '10.0.0.5', username: 'alice@corp.local', port: 22 },
        ];

        const cases = [
            { q: 'root@10.0.0.1', expectedId: 'p1' },
            { q: 'ROOT@10.0.0.1', expectedId: 'p1' },
            { q: '10.0.0.1:22', expectedId: 'p1' },
            { q: 'root@10.0.0.1:22', expectedId: 'p1' },
            { q: '10.0.0.2:22', expectedId: 'p2' },
            { q: '[::1]:22', expectedId: 'p3' },
            { q: '[::1]:22', expectedId: 'p4' },
            { q: 'alice@corp.local@10.0.0.5', expectedId: 'p5' },
        ];
        for (const { q, expectedId } of cases) {
            ctx.filterSSHManager(entry.listId, q);
            assert.ok(list.innerHTML.includes(`data-profile-id="${expectedId}"`), `expected ${expectedId} rendered for ${q}`);
            assert.ok(!list.innerHTML.includes('没有匹配的连接'), `must not show empty state for ${q}`);

            input.value = q;
            const ev = mkEvt({ key: 'Enter' });
            input.dispatch('keydown', ev);
            assert.equal(ev.defaultPrevented, false, `Enter must not quick-add for matching ${q}`);
        }
        assert.deepEqual(ctx.__openedOverlays, []);
    });

    test(`${entry.label}: non-matching structured queries return 0 matches and open quick-add on Enter with parsed fields`, () => {
        const cases = [
            {
                profiles: [{ id: 'p1', name: 'Prod', host: '10.0.0.1', username: 'root', port: 22 }],
                query: '10.0.0.1:2222',
                wantHost: '10.0.0.1',
                wantUser: '',
                wantPort: '2222',
                wantFocusId: 'ssh-edit-user',
            },
            {
                profiles: [{ id: 'p1', name: 'Prod', host: '10.0.0.1', username: 'root', port: 22 }],
                query: 'admin@10.0.0.1',
                wantHost: '10.0.0.1',
                wantUser: 'admin',
                wantPort: '22',
                wantFocusId: 'ssh-edit-password',
            },
            {
                profiles: [{ id: 'p10', name: 'Ten', host: '10.0.0.10', username: 'root', port: 22 }],
                query: 'root@10.0.0.1',
                wantHost: '10.0.0.1',
                wantUser: 'root',
                wantPort: '22',
                wantFocusId: 'ssh-edit-password',
            },
        ];

        for (const c of cases) {
            const state = loadRealSshManagerVm();
            const { ctx } = state;
            const input = entry.pick(state);
            const list = ctx.document.getElementById(entry.listId);
            ctx.TabManager.sshProfiles = c.profiles;

            ctx.filterSSHManager(entry.listId, c.query);
            assert.match(list.innerHTML, /没有匹配的连接/);
            assert.match(list.innerHTML, /按 Enter 直接添加该主机/);

            input.value = c.query;
            const ev = mkEvt({ key: 'Enter' });
            input.dispatch('keydown', ev);
            ctx.__advance(200);

            assert.equal(ev.defaultPrevented, true, `Enter triggers quick-add for ${c.query}`);
            assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
            assert.equal(ctx.document.getElementById('ssh-edit-name').value, c.wantHost);
            assert.equal(ctx.document.getElementById('ssh-edit-host').value, c.wantHost);
            assert.equal(ctx.document.getElementById('ssh-edit-user').value, c.wantUser);
            assert.equal(ctx.document.getElementById('ssh-edit-port').value, c.wantPort);
            assert.equal(ctx.document.activeElement, ctx.document.getElementById(c.wantFocusId));
        }
    });

    test(`${entry.label}: non-host Chinese query shows name-prefill hint, fills name only, leaves host empty, and focuses host`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        const list = ctx.document.getElementById(entry.listId);
        ctx.TabManager.sshProfiles = [
            { id: 'p1', name: 'Dev', host: '10.0.0.1', username: 'root', port: 22 },
        ];

        ctx.filterSSHManager(entry.listId, '生产');
        assert.match(list.innerHTML, /没有匹配的连接/);
        assert.match(list.innerHTML, /按 Enter 新建连接并预填名称，或调整\/清空搜索。/);
        assert.ok(!list.innerHTML.includes('添加该主机'), 'Chinese query must not claim host quick-add');

        input.value = '生产';
        const ev = mkEvt({ key: 'Enter' });
        input.dispatch('keydown', ev);
        ctx.__advance(200);

        const hostEl = ctx.document.getElementById('ssh-edit-host');
        assert.equal(ev.defaultPrevented, true);
        assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
        assert.equal(ctx.document.getElementById('ssh-edit-name').value, '生产');
        assert.equal(hostEl.value, '', 'host must stay empty for Chinese name query');
        assert.equal(ctx.document.getElementById('ssh-edit-user').value, '');
        assert.equal(ctx.document.getElementById('ssh-edit-port').value, '22');
        assert.equal(ctx.document.activeElement, hostEl, 'focus moves straight to host input');
        assert.equal(hostEl.classList.contains('ssh-autofocus'), true);

        hostEl.blur();
        assert.equal(hostEl.classList.contains('ssh-autofocus'), false);

        // Reopening blank add dialog without blurring clears ssh-autofocus on host too.
        input.value = '生产';
        input.dispatch('keydown', mkEvt({ key: 'Enter' }));
        ctx.__advance(200);
        assert.equal(hostEl.classList.contains('ssh-autofocus'), true);
        ctx.openSSHEdit(true);
        assert.equal(hostEl.classList.contains('ssh-autofocus'), false);
    });

    test(`${entry.label}: IME composing Enter does not trigger quick-add`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [];
        input.value = '192.168.88.1';

        const ev1 = mkEvt({ key: 'Enter', isComposing: true });
        input.dispatch('keydown', ev1);
        const ev2 = mkEvt({ key: 'Enter', keyCode: 229 });
        input.dispatch('keydown', ev2);

        assert.equal(ev1.defaultPrevented, false);
        assert.equal(ev2.defaultPrevented, false);
        assert.deepEqual(ctx.__openedOverlays, []);
    });

    test(`${entry.label}: modified Enter (Ctrl/Alt/Meta/Shift) does not trigger quick-add`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [];
        input.value = '192.168.88.2';

        for (const mod of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) {
            const ev = mkEvt({ key: 'Enter', [mod]: true });
            input.dispatch('keydown', ev);
            assert.equal(ev.defaultPrevented, false, `${mod}+Enter must not trigger quick-add`);
        }
        assert.deepEqual(ctx.__openedOverlays, []);
    });

    test(`${entry.label}: zero profiles + typed IP + Enter opens add dialog prefilled`, () => {
        const state = loadRealSshManagerVm();
        const { ctx } = state;
        const input = entry.pick(state);
        ctx.TabManager.sshProfiles = [];

        input.value = '[2001:db8::9]:2200';
        const ev = mkEvt({ key: 'Enter' });
        input.dispatch('keydown', ev);
        ctx.__advance(200);

        assert.equal(ev.defaultPrevented, true);
        assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
        assert.equal(ctx.document.getElementById('ssh-edit-name').value, '2001:db8::9');
        assert.equal(ctx.document.getElementById('ssh-edit-host').value, '2001:db8::9');
        assert.equal(ctx.document.getElementById('ssh-edit-port').value, '2200');
        assert.equal(ctx.document.activeElement, ctx.document.getElementById('ssh-edit-user'));
    });
}

test('overlay mutual exclusion: quick-add from SSH manager overlay closes overlay-ssh-manager', () => {
    const { ctx, overlaySearch } = loadRealSshManagerVm();
    ctx.TabManager.sshProfiles = [];
    ctx.openSSHManager();
    const mgrOverlay = ctx.document.getElementById('overlay-ssh-manager');
    const editOverlay = ctx.document.getElementById('overlay-ssh-edit');
    assert.equal(mgrOverlay.classList.contains('open'), true);

    overlaySearch.value = '10.10.10.10';
    overlaySearch.dispatch('keydown', mkEvt({ key: 'Enter' }));

    assert.equal(mgrOverlay.classList.contains('open'), false, 'manager overlay dismissed by openOverlay');
    assert.equal(editOverlay.classList.contains('open'), true, 'edit overlay opened in its place');
});

test('end-to-end quick-add keyboard flow: IP -> Enter -> user -> password -> Enter persists cleanly', async () => {
    const { ctx, settingsSearch } = loadRealSshManagerVm();
    ctx.TabManager.sshProfiles = [];
    const savedBatches = [];
    ctx.ipcRenderer.invoke = async (cmd, payload) => {
        if (cmd === 'encrypt-password') return { encrypted: 'enc:' + payload.plaintext };
        if (cmd === 'save-ssh-profiles') {
            savedBatches.push(payload.sshProfiles);
            return { ok: true };
        }
        return {};
    };

    settingsSearch.value = '192.168.50.12';
    settingsSearch.dispatch('keydown', mkEvt({ key: 'Enter' }));
    ctx.__advance(200);

    // Focus landed on username; name was mirrored from host so Save needs no extra detour.
    assert.equal(ctx.document.activeElement, ctx.document.getElementById('ssh-edit-user'));
    ctx.document.getElementById('ssh-edit-user').value = 'ops';
    const pwdEl = ctx.document.getElementById('ssh-edit-password');
    pwdEl.value = 's3cret';
    pwdEl.dispatch('keydown', mkEvt({ key: 'Enter' }));

    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    assert.equal(savedBatches.length, 1, 'profile saved on first try without name-empty error');
    assert.equal(ctx.__toasts.some(t => t.isError), false, 'no error toast emitted');
    const saved = ctx.TabManager.sshProfiles[0];
    assert.equal(saved.name, '192.168.50.12');
    assert.equal(saved.host, '192.168.50.12');
    assert.equal(saved.username, 'ops');
    assert.equal(saved.port, 22);
    assert.equal(saved.encryptedPassword, 'enc:s3cret');
    assert.equal(sshDisplayModel(saved).named, false, 'name === host renders cleanly without duplication');
    assert.equal(ctx.document.getElementById('overlay-ssh-edit').classList.contains('open'), false);
});

test('end-to-end quick-add keyboard flow: user@host:port -> Enter -> type password -> Enter saves immediately', async () => {
    const { ctx, overlaySearch } = loadRealSshManagerVm();
    ctx.TabManager.sshProfiles = [];
    const savedBatches = [];
    ctx.ipcRenderer.invoke = async (cmd, payload) => {
        if (cmd === 'encrypt-password') return { encrypted: 'enc:' + payload.plaintext };
        if (cmd === 'save-ssh-profiles') {
            savedBatches.push(payload.sshProfiles);
            return { ok: true };
        }
        return {};
    };

    overlaySearch.value = 'root@10.0.0.88:2222';
    overlaySearch.dispatch('keydown', mkEvt({ key: 'Enter' }));
    ctx.__advance(200);

    const pwdEl = ctx.document.getElementById('ssh-edit-password');
    assert.equal(ctx.document.activeElement, pwdEl, 'password focused immediately');
    pwdEl.value = 'hunter2';
    pwdEl.dispatch('keydown', mkEvt({ key: 'Enter' }));

    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    assert.equal(savedBatches.length, 1);
    assert.equal(ctx.__toasts.some(t => t.isError), false);
    const saved = ctx.TabManager.sshProfiles[0];
    assert.equal(saved.name, '10.0.0.88');
    assert.equal(saved.host, '10.0.0.88');
    assert.equal(saved.username, 'root');
    assert.equal(saved.port, 2222);
    assert.equal(saved.encryptedPassword, 'enc:hunter2');
});

test('openSSHEdit 100ms timer aborts cleanly if closed via closeSSHEdit or closeAllOverlays before firing', () => {
    // Case 1: closeSSHEdit() before 100ms
    {
        const { ctx } = loadRealSshManagerVm();
        const beforeConverts = ctx.__convertSelectsCalls();
        ctx.openSSHEdit(true, null, { host: '10.0.0.5', user: '', port: '' });
        ctx.closeSSHEdit();
        ctx.document.activeElement = ctx.document.body;

        ctx.__advance(200);

        assert.equal(ctx.document.activeElement, ctx.document.body, 'closed dialog must not steal focus');
        assert.equal(ctx.document.getElementById('ssh-edit-user').classList.contains('ssh-autofocus'), false);
        assert.equal(ctx.__convertSelectsCalls(), beforeConverts, 'deferred init skipped after closeSSHEdit');
    }

    // Case 2: closeAllOverlays() (Esc path) before 100ms
    {
        const { ctx } = loadRealSshManagerVm();
        const beforeConverts = ctx.__convertSelectsCalls();
        ctx.openSSHEdit(true, null, { host: '10.0.0.6', user: 'root', port: '' });
        ctx.closeAllOverlays();
        ctx.document.activeElement = ctx.document.body;

        ctx.__advance(200);

        assert.equal(ctx.document.activeElement, ctx.document.body, 'Esc-dismissed dialog must not steal focus');
        assert.equal(ctx.document.getElementById('ssh-edit-password').classList.contains('ssh-autofocus'), false);
        assert.equal(ctx.__convertSelectsCalls(), beforeConverts, 'deferred init skipped after closeAllOverlays');
    }
});

test('bindSSHSearchQuickAdd is idempotent and never stacks listeners', () => {
    const { ctx, overlaySearch, settingsSearch } = loadRealSshManagerVm();
    ctx.bindSSHSearchQuickAdd();
    ctx.bindSSHSearchQuickAdd();

    assert.equal((overlaySearch._listeners.get('keydown') || []).length, 1);
    assert.equal((settingsSearch._listeners.get('keydown') || []).length, 1);
});

test('quick-add via Enter closes an open floating add-connection menu', () => {
    const { ctx, overlaySearch } = loadRealSshManagerVm();
    ctx.TabManager.sshProfiles = [];
    const trigger = ctx.document.createElement('button');
    ctx.document.body.appendChild(trigger);
    ctx.openSSHAddMenu(trigger);
    const menu = ctx.document.getElementById('ssh-add-menu');
    assert.equal(menu.classList.contains('open'), true);

    overlaySearch.value = '10.9.8.7';
    overlaySearch.dispatch('keydown', mkEvt({ key: 'Enter' }));

    assert.equal(menu.classList.contains('open'), false, 'floating add menu dismissed');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
});

test('renderSSHManagerInto shows Enter hint only when quick-add is valid and never interpolates raw query', () => {
    const { ctx } = loadRealSshManagerVm();
    const list = ctx.document.getElementById('settings-ssh-list');
    ctx.TabManager.sshProfiles = [
        { id: 'p1', name: 'Prod', host: '10.0.0.1', username: 'root', port: 22 },
    ];

    // Valid host query shows host quick-add hint.
    ctx.filterSSHManager('settings-ssh-list', '192.168.1.99');
    assert.match(list.innerHTML, /没有匹配的连接/);
    assert.match(list.innerHTML, /按 Enter 直接添加该主机，或调整\/清空搜索。/);

    // Whitespace-free hostile non-host query uses name-prefill hint and never interpolates raw query.
    ctx.filterSSHManager('settings-ssh-list', '<script>alert(1)</script>');
    assert.match(list.innerHTML, /没有匹配的连接/);
    assert.match(list.innerHTML, /按 Enter 新建连接并预填名称，或调整\/清空搜索。/);
    assert.ok(!list.innerHTML.includes('<script>'), 'raw query must never enter innerHTML');

    // Non-host Chinese query uses name-prefill wording instead of host quick-add.
    ctx.filterSSHManager('settings-ssh-list', '生产');
    assert.match(list.innerHTML, /没有匹配的连接/);
    assert.match(list.innerHTML, /按 Enter 新建连接并预填名称，或调整\/清空搜索。/);
    assert.ok(!list.innerHTML.includes('添加该主机'));

    // Multi-word or malformed non-host endpoint queries fall back to the standard search hint.
    for (const q of ['prod server', 'root@生产', '[生产]', '生产:22', '///', '---', '...', ':::', '___', '%%%', 'root@---', '[...]:22', '---:22']) {
        ctx.filterSSHManager('settings-ssh-list', q);
        assert.match(list.innerHTML, /没有匹配的连接/);
        assert.match(list.innerHTML, /试试调整或清空搜索/);
        assert.ok(!list.innerHTML.includes('按 Enter'), `no quick-add hint for ${JSON.stringify(q)}`);
    }

    // Zero-profile list: distinguishes host quick-add, name prefill, invalid query, and cleared search.
    ctx.TabManager.sshProfiles = [];
    ctx.filterSSHManager('settings-ssh-list', '192.168.1.99');
    assert.match(list.innerHTML, /暂无 SSH 连接/);
    assert.match(list.innerHTML, /按 Enter 直接添加该主机，或点击下方按钮新建。/);

    ctx.filterSSHManager('settings-ssh-list', '生产');
    assert.match(list.innerHTML, /暂无 SSH 连接/);
    assert.match(list.innerHTML, /按 Enter 新建连接并预填名称，或点击下方按钮新建。/);
    assert.ok(!list.innerHTML.includes('添加该主机'));

    ctx.filterSSHManager('settings-ssh-list', 'root@生产');
    assert.match(list.innerHTML, /密码使用 Windows DPAPI 加密存储/);
    assert.ok(!list.innerHTML.includes('按 Enter'));

    ctx.filterSSHManager('settings-ssh-list', '');
    assert.match(list.innerHTML, /密码使用 Windows DPAPI 加密存储/);
});

test('backwards compatibility: openSSHEdit(true) with no prefill preserves blank form and name focus', () => {
    const { ctx } = loadRealSshManagerVm();
    ctx.openSSHEdit(true, null, { host: '1.2.3.4', user: 'u', port: '2222' });
    ctx.__advance(200);
    assert.equal(ctx.document.getElementById('ssh-edit-host').value, '1.2.3.4');

    // Subsequent plain openSSHEdit(true) must reset everything cleanly.
    ctx.openSSHEdit(true);
    ctx.__advance(200);
    assert.equal(ctx.document.getElementById('ssh-edit-name').value, '');
    assert.equal(ctx.document.getElementById('ssh-edit-host').value, '');
    assert.equal(ctx.document.getElementById('ssh-edit-user').value, '');
    assert.equal(ctx.document.getElementById('ssh-edit-port').value, '22');
    assert.equal(ctx.document.activeElement, ctx.document.getElementById('ssh-edit-name'));
});

test('backwards compatibility: openSSHEdit(false, id) ignores prefill and loads stored profile', () => {
    const { ctx } = loadRealSshManagerVm();
    ctx.TabManager.sshProfiles = [
        { id: 'p1', name: 'Saved', host: '10.1.2.3', username: 'admin', port: 2201 },
    ];

    ctx.openSSHEdit(false, 'p1', { host: '9.9.9.9', user: 'wrong', port: '9999' });
    ctx.__advance(200);

    assert.equal(ctx.document.getElementById('ssh-edit-name').value, 'Saved');
    assert.equal(ctx.document.getElementById('ssh-edit-host').value, '10.1.2.3');
    assert.equal(ctx.document.getElementById('ssh-edit-user').value, 'admin');
    assert.equal(ctx.document.getElementById('ssh-edit-port').value, 2201);
    assert.equal(ctx.document.activeElement, ctx.document.getElementById('ssh-edit-name'));
});

test('openSSHQuickAddFromSearch opens prefilled editor, falls back to name when password hidden, and clears ssh-autofocus on blur', () => {
    const { ctx } = loadRealSshManagerVm();
    assert.equal(ctx.openSSHQuickAddFromSearch('   '), false);
    assert.equal(ctx.openSSHQuickAddFromSearch('prod server'), false);
    assert.deepEqual(ctx.__openedOverlays, []);

    assert.equal(ctx.openSSHQuickAddFromSearch('10.88.0.1:2202'), true);
    ctx.__advance(200);
    const userEl = ctx.document.getElementById('ssh-edit-user');
    assert.deepEqual(ctx.__openedOverlays, ['overlay-ssh-edit']);
    assert.equal(ctx.document.getElementById('ssh-edit-name').value, '10.88.0.1');
    assert.equal(ctx.document.getElementById('ssh-edit-host').value, '10.88.0.1');
    assert.equal(ctx.document.getElementById('ssh-edit-port').value, '2202');
    assert.equal(ctx.document.activeElement, userEl);
    assert.equal(userEl.classList.contains('ssh-autofocus'), true);

    userEl.blur();
    assert.equal(userEl.classList.contains('ssh-autofocus'), false);

    // Fallback check: if password input is hidden/disabled before the 100ms timer fires,
    // user+host prefill falls back cleanly to ssh-edit-name.
    assert.equal(ctx.openSSHQuickAddFromSearch('ops@10.88.0.2'), true);
    ctx.document.getElementById('ssh-edit-password').disabled = true;
    ctx.__advance(200);
    assert.equal(ctx.document.activeElement, ctx.document.getElementById('ssh-edit-name'));
});
