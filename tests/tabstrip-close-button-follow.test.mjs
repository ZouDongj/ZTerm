// Tab-strip add/menu buttons following a tab close. Root cause of the fixed
// bug: #btn-add-tab/#btn-menu are flex siblings AFTER #tab-viewport (app.css),
// outside the FLIP capture/re-hold system that only iterates .tab elements —
// so on a close they teleported one beat late, when the dying slot collapsed
// at doRemove, instead of sliding with the follower tabs at close initiation.
// Driven through the REAL tabs.js in the shared renderer VM
// (tests/helpers/renderer-vm.mjs); only the environment is faked. The fake
// DOM carries no animation engine, so each relevant element is instrumented
// with a recording WAAPI surface: animate() stores a controllable fake
// Animation, getAnimations() reports the live ones — exactly the contract
// _slideStripTab/_cancelStripSlides consume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadVm, wiredTab } from './helpers/renderer-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.resolve(__dirname, '../src/renderer/app.css'), 'utf8');

// Body (declarations between the braces) of a single `selector{...}` rule.
const ruleBody = (selector) => {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(esc + '\\s*\\{([^}]*)\\}'));
    assert.ok(m, `rule not found: ${selector}`);
    return m[1];
};

// Recording WAAPI surface for one element: every animate() call lands in
// _animateCalls and stays live until cancel() removes it (the browser's
// getAnimations() reports unfinished, uncancelled animations).
function instrumentEl(el) {
    el._animations = [];
    el._animateCalls = [];
    el.animate = (keyframes, options) => {
        const anim = {
            id: '', keyframes, options, cancelled: false, finished: false,
            finish() { this.finished = true; },
            cancel() {
                this.cancelled = true;
                const i = el._animations.indexOf(this);
                if (i >= 0) el._animations.splice(i, 1);
            },
        };
        el._animateCalls.push(anim);
        el._animations.push(anim);
        return anim;
    };
    el.getAnimations = () => el._animations.slice();
    return el;
}

const liveStripSlides = (el) => el.getAnimations().filter(a => a.id === 'zterm-strip-slide');

// `count` rendered local tabs with both strip buttons mounted (the shared
// stub pre-mounts only #btn-add-tab; the page mounts #btn-menu at init) and
// a recording WAAPI surface on every strip element. Instrumentation must
// come after the last render(): the render rebuilds every tab element.
function stripFixture(ctx, count = 3) {
    for (let i = 1; i <= count; i += 1) wiredTab(ctx, 't' + i, 'b' + i, null);
    ctx.TabManager.render();
    const bar = ctx.document.getElementById('tabbar');
    const menuBtn = ctx.document.createElement('div');
    menuBtn.id = 'btn-menu';
    bar.appendChild(menuBtn);
    ctx.TabManager.switchTo('t1'); // active-tab close: the realistic path
    const vp = ctx.document.getElementById('tab-viewport');
    vp.querySelectorAll('.tab').forEach(el => { el.offsetWidth = 120; instrumentEl(el); });
    const addBtn = instrumentEl(ctx.document.getElementById('btn-add-tab'));
    instrumentEl(menuBtn);
    return { bar, vp, addBtn, menuBtn };
}

// Complete only the strip-owned WAAPI slides, then let the real render
// re-anchor the completed hold through its near-equal inline fast path.
// Fixed inert tab widths supply the layout measurement missing from the VM.
function inlineCloseHold(ctx, fixture) {
    const { vp, addBtn, menuBtn } = fixture;
    const createElement = ctx.document.createElement;
    ctx.document.createElement = (...args) => {
        const el = createElement(...args);
        Object.defineProperty(el, 'offsetWidth', { configurable: true,
            get: () => el.classList.contains('tab') ? (parseFloat(el.style.width) || 110) : 0 });
        return el;
    };
    vp.querySelectorAll('.tab').forEach(el => { el.offsetWidth = 110; });
    for (const btn of [addBtn, menuBtn]) {
        btn.getBoundingClientRect = () => {
            const own = liveStripSlides(btn).at(-1);
            const transform = own?.finished ? own.keyframes.at(-1).transform : btn.style.transform;
            const x = Number(String(transform || '').match(/^translateX\((-?[\d.]+)px\)$/)?.[1] || 0);
            return { left: 300 + x, right: 326 + x, top: 0, bottom: 26, width: 26, height: 26 };
        };
    }
    ctx.TabManager.switchTo('t3');
    ctx.TabManager.closeTab('t1'); // close a background tab without an active-tab reflow
    for (const btn of [addBtn, menuBtn]) {
        for (const animation of liveStripSlides(btn)) animation.finish();
    }
    ctx.TabManager.render();
    assert.ok(ctx.TabManager._closingTabs.has('t1'), 'the real re-anchor runs inside the close window');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(btn.style.transform, 'translateX(-112px)', 'the actual inline fast path owns one 110px slot plus gap');
        assert.equal(liveStripSlides(btn).length, 0, 'this is the inline path, not an unfinished WAAPI slide');
    }
}

test('final removal clears the real re-anchor inline hold and leaves unrelated animations alive', () => {
    const ctx = loadVm();
    const fixture = stripFixture(ctx);
    inlineCloseHold(ctx, fixture);
    ctx.TabManager.render(); // a second close-window render continues the same near-equal hold
    for (const btn of [fixture.addBtn, fixture.menuBtn]) {
        assert.equal(btn.style.transform, 'translateX(-112px)', 're-anchoring neither drops nor doubles the inline offset');
        assert.equal(liveStripSlides(btn).length, 0, 'continuation stays on the real inline fast path');
    }
    const unrelated = [fixture.addBtn, fixture.menuBtn].map(btn => {
        const animation = btn.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 1000 });
        animation.id = 'unrelated-feedback';
        return animation;
    });
    ctx.__tq.advance(200); // actual doRemove + final render
    assert.equal(ctx.TabManager._closingTabs.size, 0);
    for (const [index, btn] of [fixture.addBtn, fixture.menuBtn].entries()) {
        assert.equal(btn.style.transform, '', 'no strip-owned inline offset may survive the final settle');
        assert.equal(unrelated[index].cancelled, false, 'unrelated feedback is not strip-owned');
    }
});

test('owned inline close holds restore a previous unrelated inline transform', () => {
    const ctx = loadVm();
    const fixture = stripFixture(ctx);
    fixture.addBtn.style.transform = 'rotate(4deg)';
    fixture.menuBtn.style.transform = 'scale(0.9)';
    inlineCloseHold(ctx, fixture);
    ctx.__tq.advance(200);
    assert.equal(fixture.addBtn.style.transform, 'rotate(4deg)');
    assert.equal(fixture.menuBtn.style.transform, 'scale(0.9)');
});

test('a later unrelated inline replacement is preserved at the final close settle', () => {
    const ctx = loadVm();
    const fixture = stripFixture(ctx);
    inlineCloseHold(ctx, fixture);
    fixture.addBtn.style.transform = 'translateY(5px)';
    fixture.menuBtn.style.transform = 'rotate(7deg)';
    ctx.__tq.advance(200);
    assert.equal(fixture.addBtn.style.transform, 'translateY(5px)');
    assert.equal(fixture.menuBtn.style.transform, 'rotate(7deg)');
});

test('strip cancellation and drag guards preserve unowned transforms and animations', () => {
    const ctx = loadVm();
    const fixture = stripFixture(ctx);
    const dragged = fixture.vp.querySelector('.tab[data-tab="t1"]');
    const elements = [fixture.addBtn, fixture.menuBtn, dragged];
    for (const el of elements) {
        el.style.transform = 'translateX(41px)';
        const animation = el.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 1000 });
        animation.id = 'unrelated-drag-feedback';
        ctx._cancelStripSlides(el);
        assert.equal(el.style.transform, 'translateX(41px)');
        assert.equal(animation.cancelled, false);
    }
    ctx.TabManager._dragTab = { sourceTabId: 't1' };
    ctx.TabManager._closingTabs.add('t2');
    ctx.TabManager._reholdStripButtonSlides(fixture.vp, new Map());
    ctx.TabManager._reholdStripSlides(fixture.vp, new Map());
    for (const el of elements) assert.equal(el.style.transform, 'translateX(41px)', 'drag owns these transforms');
});

test('close initiation slides the add/menu buttons along with the follower tabs', () => {
    const ctx = loadVm();
    const { vp, addBtn, menuBtn } = stripFixture(ctx);

    ctx.TabManager.closeTab('t1');

    for (const [label, btn] of [['#btn-add-tab', addBtn], ['#btn-menu', menuBtn]]) {
        assert.equal(btn._animateCalls.length, 1, `${label} received exactly one slide`);
        const call = btn._animateCalls[0];
        // Index-by-index comparison: keyframes was built inside the VM, and
        // deepEqual on a cross-realm array fails on the prototype alone.
        assert.equal(call.keyframes.length, 2, `${label} slide is a single from->to`);
        assert.equal(call.keyframes[0].transform, 'translateX(0px)', `${label} starts at the current offset`);
        assert.equal(call.keyframes[1].transform, 'translateX(-122px)',
            `${label} slides one dying slot (120px tab + 2px gap) to the left`);
        assert.equal(call.options.duration, 180, `${label} shares the tab slide duration`);
        assert.equal(call.options.easing, 'cubic-bezier(0.05, 0.7, 0.1, 1)', `${label} shares the tab slide curve`);
        assert.equal(call.options.fill, 'forwards', `${label} holds the slide until the slot collapses`);
        assert.equal(call.id, 'zterm-strip-slide', `${label} slide carries the scoped cancel id`);
    }
    // The follower tabs slide through the pre-existing mechanism, and the
    // dying tab itself is never slid (fade only, per the .tab-exit rule).
    assert.ok(vp.querySelector('.tab[data-tab="t2"]')._animateCalls.length >= 1, 'follower tab still slides');
    assert.equal(vp.querySelector('.tab[data-tab="t1"]')._animateCalls.length, 0, 'closing tab only fades');
});

test('the removal render cancels the button slide holds in the same settle', () => {
    const ctx = loadVm();
    const { addBtn, menuBtn } = stripFixture(ctx);

    ctx.TabManager.closeTab('t1');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 1, 'the hold is live inside the fade window');
    }

    ctx.__tq.advance(200); // doRemove: splice + render
    assert.equal(ctx.TabManager.tabs.length, 2, 'the dying tab is gone');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 0, 'the hold was cancelled as the slot collapsed');
        assert.ok(btn._animateCalls[0].cancelled, 'cancel(), not replacement, retired the hold');
    }
    // Nothing resurrects a hold afterwards.
    ctx.TabManager.render();
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 0, 'a later idle render leaves the buttons clean');
    }
});

test('a close burst keeps the button hold until the LAST dying slot settles', () => {
    const ctx = loadVm();
    const { addBtn, menuBtn } = stripFixture(ctx, 4);

    ctx.TabManager.closeTab('t1'); // removal at t=200
    ctx.TabManager.closeTab('t2'); // removal staggered to t=200+120
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(btn._animateCalls.length, 2, 'the second close re-targets the hold');
        assert.ok(btn._animateCalls[0].cancelled, 'the superseded hold was cancelled');
        assert.equal(liveStripSlides(btn).length, 1, 'exactly one live hold during the burst');
    }

    ctx.__tq.advance(200); // the first slot collapses; t2 is still dying
    assert.equal(ctx.TabManager.tabs.length, 3, 'only the first tab settled');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 1, 'still held: another dying slot is owed');
    }

    ctx.__tq.advance(120); // the second slot collapses
    assert.equal(ctx.TabManager.tabs.length, 2, 'both tabs settled');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 0, 'cancelled once the last dying slot collapsed');
    }
});

// The burst intermediate render must not just KEEP the hold — the settled
// slot's width already collapsed out of the layout, so the held offset is
// stale by exactly that width (the buttons would jump a full slot at each
// intermediate doRemove and snap back at the settle). The render re-anchors
// the hold onto the REMAINING dying width, like _reholdStripSlides does for
// the follower tabs.
test('the burst intermediate render re-anchors the button hold to the remaining dying width', () => {
    const ctx = loadVm();
    const { addBtn, menuBtn } = stripFixture(ctx, 4);

    ctx.TabManager.closeTab('t1');
    ctx.TabManager.closeTab('t2');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(btn._animateCalls.length, 2, 'burst: second close re-targeted the hold');
        assert.equal(liveStripSlides(btn).length, 1, 'burst: one live hold');
    }

    ctx.__tq.advance(200); // t1's slot collapses inside this render
    for (const btn of [addBtn, menuBtn]) {
        const live = liveStripSlides(btn);
        assert.equal(live.length, 1, 'one re-anchored hold, not a stale one');
        // Geometry note: render rebuilt the dying tab element, so the VM reads
        // its width as 0 — the remaining dying width here is just the 2px
        // strip gap (in a real layout: t2's 120px + 2). The pin is the
        // RETARGET to remaining-only, not the absolute figure.
        assert.equal(live[0].keyframes[1].transform, 'translateX(-2px)',
            'the hold retargets to the remaining dying slot only');
        assert.notEqual(live[0], btn._animateCalls[1], 'the re-anchor replaced the burst hold');
        assert.ok(btn._animateCalls[1].cancelled, 'the stale full-owed hold was cancelled');
    }
});

// doRemove's early return (the tab was already removed by another path) runs
// no render — the button hold from the close slide would linger until the
// next unrelated render. It settles inline now.
test('a doRemove that finds the tab already gone still settles the button hold', () => {
    const ctx = loadVm();
    const { addBtn, menuBtn } = stripFixture(ctx);

    ctx.TabManager.closeTab('t1');
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 1, 'hold armed by the close');
    }
    // Another path (drag-extract, teardown, ...) removes the tab before the
    // fade timer fires.
    ctx.TabManager.tabs.splice(ctx.TabManager.tabs.findIndex(t => t.id === 't1'), 1);

    ctx.__tq.advance(200); // doRemove takes the cur < 0 early return
    for (const btn of [addBtn, menuBtn]) {
        assert.equal(liveStripSlides(btn).length, 0, 'the hold settled without waiting for a render');
    }
});

// The buttons move on a close only when the viewport actually shrinks:
// overflow keeps it clamped to the availability, and sharing recomputes the
// widths at the removal unless the close deferral holds them (pointer over
// the strip). Sliding the buttons there would move them AWAY from their
// final position (a left-then-right bounce).
test('overflow keeps the buttons parked (the viewport width stays clamped)', () => {
    const ctx = loadVm();
    const { bar, addBtn, menuBtn } = stripFixture(ctx);
    bar.classList.add('tabbar-overflow'); // the state marker the guard reads

    ctx.TabManager.closeTab('t1');

    assert.equal(addBtn._animateCalls.length, 0, 'overflow: add button parked');
    assert.equal(menuBtn._animateCalls.length, 0, 'overflow: menu button parked');
});

test('sharing slides the buttons only while the close deferral pins the widths', () => {
    // Sharing without the pointer over the strip: the removal re-shares the
    // availability, the viewport width is unchanged — buttons parked.
    const ctx = loadVm();
    const { bar, addBtn, menuBtn } = stripFixture(ctx);
    bar.classList.add('tabbar-sharing');

    ctx.TabManager.closeTab('t1');

    assert.equal(addBtn._animateCalls.length, 0, 'sharing recompute: add button parked');
    assert.equal(menuBtn._animateCalls.length, 0, 'sharing recompute: menu button parked');

    // Sharing with the pointer over the strip: the deferral holds every
    // width, so the collapse shrinks the viewport by the dying slot — the
    // buttons must slide along.
    const ctx2 = loadVm();
    const f2 = stripFixture(ctx2);
    f2.bar.classList.add('tabbar-sharing');
    ctx2.TabManager._pointerInStrip = true; // closeTab arms the deferral

    ctx2.TabManager.closeTab('t1');

    assert.equal(f2.addBtn._animateCalls.length, 1, 'deferred sharing: add button slides');
    assert.equal(f2.menuBtn._animateCalls.length, 1, 'deferred sharing: menu button slides');
    assert.equal(f2.addBtn._animateCalls[0].options.fill, 'forwards', 'held until the collapse');
});

// CSS pin: cancelling a forwards-filled WAAPI transform must land on the
// same frame the slot collapses. A `transition:all` on the buttons would
// glide that reset over another 120ms (the transform is a transitioned
// property then), re-introducing visible drift.
test('CSS pin: the strip buttons transition background/color only, never transform', () => {
    for (const sel of ['#btn-add-tab', '#btn-menu']) {
        const body = ruleBody(sel);
        assert.ok(body.includes('transition:background 0.12s,color 0.12s'),
            `${sel} narrows the hover transition to the painted properties`);
        assert.ok(!body.includes('transition:all'), `${sel} must not transition transform (WAAPI cancel glide)`);
    }
});

// ── Reduced-motion WAAPI gating (PR #108 Suggestion A) ──────────────────────

// Instrument every newly created .tab element so tests observe any animate()
// call on rebuilt nodes after render() as well as deterministic tab widths.
function trackRebuiltTabs(ctx, width = 120) {
    const createdTabs = [];
    const origCreate = ctx.document.createElement;
    ctx.document.createElement = (...args) => {
        const el = origCreate(...args);
        Object.defineProperty(el, 'offsetWidth', {
            configurable: true,
            get: () => (el.classList.contains('tab') ? (parseFloat(el.style.width) || width) : 0),
        });
        instrumentEl(el);
        const origAdd = el.classList.add;
        el.classList.add = (...cs) => {
            origAdd(...cs);
            if (cs.includes('tab') && !createdTabs.includes(el)) createdTabs.push(el);
        };
        const origClassDesc = Object.getOwnPropertyDescriptor(el, 'className');
        let cls = el.className;
        if (!origClassDesc || origClassDesc.configurable) {
            Object.defineProperty(el, 'className', {
                configurable: true,
                get: () => cls,
                set: (v) => {
                    cls = String(v || '');
                    if (cls.split(/\s+/).includes('tab') && !createdTabs.includes(el)) createdTabs.push(el);
                },
            });
        }
        return el;
    };
    return createdTabs;
}

const REDUCED_MOTION_TRIGGERS = [
    ['settings animations=false', (ctx) => { ctx._settingsConfig.animations = false; }],
    ['ZTermReducedMotion.query.matches=true', (ctx) => { ctx.ZTermReducedMotion = { query: { matches: true } }; }],
    ['matchMedia prefers-reduced-motion: reduce', (ctx) => {
        ctx.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' });
    }],
];

test('reduced motion snaps single closeTab, intermediate render re-hold, and final settle inline with zero WAAPI calls', () => {
    for (const [label, enableReducedMotion] of REDUCED_MOTION_TRIGGERS) {
        const ctx = loadVm();
        const { vp, addBtn, menuBtn } = stripFixture(ctx, 3);
        const initialTabs = [...vp.querySelectorAll('.tab')];
        const rebuiltTabs = trackRebuiltTabs(ctx, 120);
        enableReducedMotion(ctx);

        const unrelated = [addBtn, menuBtn].map(btn => {
            const anim = btn.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 1000 });
            anim.id = 'unrelated-feedback';
            return anim;
        });
        // Reset call logs after staging unrelated animations so only strip calls count.
        addBtn._animateCalls.length = 0;
        menuBtn._animateCalls.length = 0;

        ctx.TabManager.closeTab('t1');

        const t1 = vp.querySelector('.tab[data-tab="t1"]');
        const t2 = vp.querySelector('.tab[data-tab="t2"]');
        const t3 = vp.querySelector('.tab[data-tab="t3"]');
        assert.equal(t1.style.transform || '', '', `${label}: closing tab only fades`);
        assert.equal(t2.style.transform, 'translateX(-122px)', `${label}: follower t2 snaps immediately`);
        assert.equal(t3.style.transform, 'translateX(-122px)', `${label}: follower t3 snaps immediately`);
        assert.equal(addBtn.style.transform, 'translateX(-122px)', `${label}: add button snaps immediately`);
        assert.equal(menuBtn.style.transform, 'translateX(-122px)', `${label}: menu button snaps immediately`);
        for (const el of [...initialTabs, addBtn, menuBtn]) {
            assert.equal(el._animateCalls.length, 0, `${label}: zero WAAPI calls on closeTab`);
            assert.equal(liveStripSlides(el).length, 0, `${label}: zero live strip slides on closeTab`);
        }

        // Intermediate background render while t1 is still inside the staggered removal window.
        ctx.TabManager.render();
        assert.ok(ctx.TabManager._closingTabs.has('t1'), `${label}: still inside close window`);
        assert.equal(vp.querySelector('.tab[data-tab="t1"]').style.transform || '', '', `${label}: rebuilt dying tab stays unshifted`);
        assert.equal(vp.querySelector('.tab[data-tab="t2"]').style.transform, 'translateX(-122px)', `${label}: rebuilt follower t2 stays held inline`);
        assert.equal(vp.querySelector('.tab[data-tab="t3"]').style.transform, 'translateX(-122px)', `${label}: rebuilt follower t3 stays held inline`);
        assert.equal(addBtn.style.transform, 'translateX(-122px)', `${label}: add button stays held across render`);
        assert.equal(menuBtn.style.transform, 'translateX(-122px)', `${label}: menu button stays held across render`);
        for (const el of [...initialTabs, ...rebuiltTabs, addBtn, menuBtn]) {
            assert.equal(el._animateCalls.length, 0, `${label}: zero WAAPI calls during intermediate render`);
            assert.equal(liveStripSlides(el).length, 0, `${label}: zero live strip slides during intermediate render`);
        }

        // Final doRemove settlement clears all inline holds without touching unrelated animations.
        ctx.__tq.advance(200);
        assert.equal(ctx.TabManager._closingTabs.size, 0, `${label}: close window settled`);
        assert.equal(ctx.TabManager.tabs.length, 2, `${label}: dying tab removed`);
        assert.equal(addBtn.style.transform, '', `${label}: add button inline hold cleared on settle`);
        assert.equal(menuBtn.style.transform, '', `${label}: menu button inline hold cleared on settle`);
        for (const el of vp.querySelectorAll('.tab')) {
            assert.equal(el.style.transform || '', '', `${label}: remaining tab has no leftover transform`);
        }
        for (const el of [...initialTabs, ...rebuiltTabs, addBtn, menuBtn]) {
            assert.equal(el._animateCalls.length, 0, `${label}: zero WAAPI calls after final settle`);
            assert.equal(liveStripSlides(el).length, 0, `${label}: zero live strip slides after final settle`);
        }
        for (const anim of unrelated) {
            assert.equal(anim.cancelled, false, `${label}: unrelated animations remain untouched`);
        }
    }
});

test('reduced motion chains rapid burst closes inline and re-anchors remaining width across staggered doRemove', () => {
    for (const [label, enableReducedMotion] of REDUCED_MOTION_TRIGGERS.slice(0, 2)) {
        const ctx = loadVm();
        const { vp, addBtn, menuBtn } = stripFixture(ctx, 4);
        const initialTabs = [...vp.querySelectorAll('.tab')];
        const rebuiltTabs = trackRebuiltTabs(ctx, 120);
        enableReducedMotion(ctx);
        // Simulate a browser where getComputedStyle returns 'none' (e.g. hidden element):
        // _stripSlideOffset must fall back to the owned inline hold to chain burst offsets.
        ctx.getComputedStyle = () => ({ transform: 'none' });
        ctx.DOMMatrixReadOnly = class { constructor() { this.e = 0; } };
        addBtn.style.transform = 'rotate(4deg)';

        ctx.TabManager.closeTab('t1'); // scheduled at t=200
        assert.equal(vp.querySelector('.tab[data-tab="t3"]').style.transform, 'translateX(-122px)', `${label}: first close snaps t3`);
        assert.equal(addBtn.style.transform, 'translateX(-122px)', `${label}: first close snaps addBtn`);
        assert.equal(menuBtn.style.transform, 'translateX(-122px)', `${label}: first close snaps menuBtn`);

        ctx.TabManager.closeTab('t2'); // staggered to t=320; chains from -122 -> -244
        assert.equal(vp.querySelector('.tab[data-tab="t3"]').style.transform, 'translateX(-244px)', `${label}: second close chains t3 to -2*dx`);
        assert.equal(vp.querySelector('.tab[data-tab="t4"]').style.transform, 'translateX(-244px)', `${label}: second close chains t4 to -2*dx`);
        assert.equal(addBtn.style.transform, 'translateX(-244px)', `${label}: second close chains addBtn to -2*dx`);
        assert.equal(menuBtn.style.transform, 'translateX(-244px)', `${label}: second close chains menuBtn to -2*dx`);

        // First slot settles; t2 is still closing, so holds re-anchor to remaining dying width (-122px).
        ctx.__tq.advance(200);
        assert.equal(ctx.TabManager.tabs.length, 3, `${label}: t1 settled`);
        assert.equal(ctx.TabManager._closingTabs.size, 1, `${label}: t2 still closing`);
        assert.equal(vp.querySelector('.tab[data-tab="t3"]').style.transform, 'translateX(-122px)', `${label}: t3 re-anchored to remaining dying slot`);
        assert.equal(vp.querySelector('.tab[data-tab="t4"]').style.transform, 'translateX(-122px)', `${label}: t4 re-anchored to remaining dying slot`);
        assert.equal(addBtn.style.transform, 'translateX(-122px)', `${label}: addBtn re-anchored to remaining dying slot`);
        assert.equal(menuBtn.style.transform, 'translateX(-122px)', `${label}: menuBtn re-anchored to remaining dying slot`);

        // Second slot settles; inline holds clear and prior unrelated transform is restored.
        ctx.__tq.advance(120);
        assert.equal(ctx.TabManager.tabs.length, 2, `${label}: t2 settled`);
        assert.equal(ctx.TabManager._closingTabs.size, 0, `${label}: burst settled`);
        assert.equal(addBtn.style.transform, 'rotate(4deg)', `${label}: prior unrelated transform restored after burst`);
        assert.equal(menuBtn.style.transform, '', `${label}: menuBtn transform cleared`);
        for (const el of vp.querySelectorAll('.tab')) {
            assert.equal(el.style.transform || '', '', `${label}: settled tab transform cleared`);
        }
        for (const el of [...initialTabs, ...rebuiltTabs, addBtn, menuBtn]) {
            assert.equal(el._animateCalls.length, 0, `${label}: zero WAAPI calls throughout burst`);
            assert.equal(liveStripSlides(el).length, 0, `${label}: zero live strip slides throughout burst`);
        }
    }
});

test('reduced motion gates _applyStripFlip and cancels in-flight strip slides toggled mid-flight', () => {
    for (const [label, enableReducedMotion] of REDUCED_MOTION_TRIGGERS.slice(0, 2)) {
        const ctx = loadVm();
        const { vp, addBtn, menuBtn } = stripFixture(ctx, 3);
        const t2 = vp.querySelector('.tab[data-tab="t2"]');
        const t3 = vp.querySelector('.tab[data-tab="t3"]');
        const rebuiltTabs = trackRebuiltTabs(ctx, 120);

        // Start with animations enabled: launch an in-flight FLIP slide on t2
        // and close-initiation WAAPI slides on addBtn/menuBtn.
        t2.getBoundingClientRect = () => ({ left: 100, right: 220, top: 0, bottom: 26, width: 120, height: 26 });
        ctx.TabManager._applyStripFlip(vp, new Map([['t2', 220]]));
        assert.equal(liveStripSlides(t2).length, 1, `${label}: baseline FLIP animation started while animations enabled`);
        assert.equal(t2._animateCalls.length, 1);

        ctx.TabManager.closeTab('t1');
        assert.equal(liveStripSlides(addBtn).length, 1, `${label}: baseline close slide started on addBtn`);
        assert.equal(liveStripSlides(menuBtn).length, 1, `${label}: baseline close slide started on menuBtn`);

        // Attach unrelated animations that must never be cancelled.
        const unrelatedT2 = t2.animate([{ opacity: 1 }, { opacity: 0.4 }], { duration: 1000 });
        unrelatedT2.id = 'bell-flash';
        const unrelatedAdd = addBtn.animate([{ opacity: 1 }, { opacity: 0.4 }], { duration: 1000 });
        unrelatedAdd.id = 'unrelated-feedback';

        const prevT2Calls = t2._animateCalls.length;
        const prevT3Calls = t3._animateCalls.length;
        const prevAddCalls = addBtn._animateCalls.length;
        const prevMenuCalls = menuBtn._animateCalls.length;

        // Toggle reduced motion ON mid-flight.
        enableReducedMotion(ctx);

        // Subsequent _applyStripFlip must cancel stale strip slides on non-held tabs without invoking WAAPI.
        ctx.TabManager._applyStripFlip(vp, new Map([['t2', 300], ['t3', 420]]));
        assert.equal(liveStripSlides(t2).length, 0, `${label}: active zterm-strip-slide on t2 cancelled under reduced motion`);
        assert.equal(t2._animateCalls.length, prevT2Calls, `${label}: no new WAAPI call on t2 during _applyStripFlip`);
        assert.equal(t3._animateCalls.length, prevT3Calls, `${label}: no new WAAPI call on t3 during _applyStripFlip`);
        assert.equal(unrelatedT2.cancelled, false, `${label}: unrelated animation on t2 preserved`);

        // Intermediate render re-holds buttons inline and cancels their in-flight WAAPI slides.
        ctx.TabManager.render();
        assert.equal(liveStripSlides(addBtn).length, 0, `${label}: in-flight addBtn WAAPI slide cancelled on render`);
        assert.equal(liveStripSlides(menuBtn).length, 0, `${label}: in-flight menuBtn WAAPI slide cancelled on render`);
        assert.equal(addBtn._animateCalls.length, prevAddCalls, `${label}: zero new WAAPI calls on addBtn`);
        assert.equal(menuBtn._animateCalls.length, prevMenuCalls, `${label}: zero new WAAPI calls on menuBtn`);
        assert.equal(addBtn.style.transform, 'translateX(-122px)', `${label}: addBtn snapped inline`);
        assert.equal(menuBtn.style.transform, 'translateX(-122px)', `${label}: menuBtn snapped inline`);
        assert.equal(unrelatedAdd.cancelled, false, `${label}: unrelated animation on addBtn preserved`);

        // Settle clears everything with zero new WAAPI calls.
        ctx.__tq.advance(200);
        assert.equal(addBtn.style.transform, '', `${label}: addBtn settled cleanly`);
        assert.equal(menuBtn.style.transform, '', `${label}: menuBtn settled cleanly`);
        assert.equal(unrelatedAdd.cancelled, false, `${label}: unrelated animation survives final settle`);
        for (const el of rebuiltTabs) {
            assert.equal(el._animateCalls.length, 0, `${label}: rebuilt tabs made zero WAAPI calls under reduced motion`);
        }
    }
});

test('reduced motion honors native ZTermReducedMotion precedence, parks overflow buttons, and works without el.animate', () => {
    // Authoritative native ZTermReducedMotion=false overrides stale matchMedia=true.
    const ctxNativeOn = loadVm();
    const fNativeOn = stripFixture(ctxNativeOn, 3);
    ctxNativeOn.ZTermReducedMotion = { query: { matches: false } };
    ctxNativeOn.matchMedia = () => ({ matches: true });
    ctxNativeOn.TabManager.closeTab('t1');
    assert.equal(fNativeOn.addBtn._animateCalls.length, 1, 'native animationsEnabled=true overrides stale matchMedia');

    // In-app _settingsConfig.animations=false overrides native ZTermReducedMotion=false.
    const ctxAppOff = loadVm();
    const fAppOff = stripFixture(ctxAppOff, 3);
    ctxAppOff.ZTermReducedMotion = { query: { matches: false } };
    ctxAppOff._settingsConfig.animations = false;
    ctxAppOff.TabManager.closeTab('t1');
    assert.equal(fAppOff.addBtn._animateCalls.length, 0, 'in-app animations=false overrides native enabled');
    assert.equal(fAppOff.addBtn.style.transform, 'translateX(-122px)', 'in-app animations=false snaps inline');

    // Overflow keeps buttons parked under reduced motion (no inline shift, no WAAPI).
    const ctxOverflow = loadVm();
    const fOverflow = stripFixture(ctxOverflow, 3);
    ctxOverflow._settingsConfig.animations = false;
    fOverflow.bar.classList.add('tabbar-overflow');
    ctxOverflow.TabManager.closeTab('t1');
    assert.equal(fOverflow.addBtn._animateCalls.length, 0, 'overflow reduced motion: zero WAAPI on addBtn');
    assert.equal(fOverflow.menuBtn._animateCalls.length, 0, 'overflow reduced motion: zero WAAPI on menuBtn');
    assert.equal(fOverflow.addBtn.style.transform || '', '', 'overflow reduced motion: addBtn stays parked');
    assert.equal(fOverflow.menuBtn.style.transform || '', '', 'overflow reduced motion: menuBtn stays parked');

    // Elements without el.animate still snap inline and settle cleanly under reduced motion.
    const ctxNoWaapi = loadVm();
    const fNoWaapi = stripFixture(ctxNoWaapi, 3);
    ctxNoWaapi._settingsConfig.animations = false;
    for (const el of [...fNoWaapi.vp.querySelectorAll('.tab'), fNoWaapi.addBtn, fNoWaapi.menuBtn]) {
        delete el.animate;
    }
    ctxNoWaapi.TabManager.closeTab('t1');
    assert.equal(fNoWaapi.vp.querySelector('.tab[data-tab="t2"]').style.transform, 'translateX(-122px)',
        'follower snaps inline even when el.animate is absent');
    assert.equal(fNoWaapi.addBtn.style.transform, 'translateX(-122px)',
        'addBtn snaps inline even when el.animate is absent');
    ctxNoWaapi.__tq.advance(200);
    assert.equal(fNoWaapi.addBtn.style.transform, '', 'inline hold settles cleanly without el.animate');
});

test('reduced motion clears inline hold on a kept rename tab node when the closing tab settles', () => {
    const ctx = loadVm();
    const { vp, addBtn, menuBtn } = stripFixture(ctx, 3);
    const rebuiltTabs = trackRebuiltTabs(ctx, 120);
    ctx._settingsConfig.animations = false;

    // Stage t2 as an active rename node so render() keeps and reseats the same element.
    const t2 = vp.querySelector('.tab[data-tab="t2"]');
    const input = ctx.document.createElement('input');
    input.className = 'tab-rename-input';
    t2.appendChild(input);
    ctx.TabManager._renamingTabId = 't2';

    ctx.TabManager.closeTab('t1');
    assert.equal(t2.style.transform, 'translateX(-122px)', 'kept rename tab snaps inline on close');

    // Intermediate render preserves the kept node and its inline hold.
    ctx.TabManager.render();
    assert.equal(vp.querySelector('.tab[data-tab="t2"]'), t2, 'rename node survived intermediate render');
    assert.equal(t2.style.transform, 'translateX(-122px)', 'kept rename tab retains inline hold during close window');

    // Final settle removes t1 and clears the kept rename tab inline hold.
    ctx.__tq.advance(200);
    assert.equal(vp.querySelector('.tab[data-tab="t2"]'), t2, 'rename node survived final settle render');
    assert.equal(t2.style.transform, '', 'kept rename tab inline hold cleared on settle');
    assert.equal(addBtn.style.transform, '', 'addBtn cleared on settle');
    assert.equal(menuBtn.style.transform, '', 'menuBtn cleared on settle');
    for (const el of [t2, ...rebuiltTabs, addBtn, menuBtn]) {
        assert.equal(el._animateCalls.length, 0, 'zero WAAPI calls throughout rename-keep close cycle');
    }
});

// Realistic visual rect for a strip element: base layout left plus any active
// inline translateX(...) or finished strip WAAPI transform.
function attachTransformAwareRect(el, getBaseLeft) {
    el.getBoundingClientRect = () => {
        const own = typeof el.getAnimations === 'function' ? liveStripSlides(el).at(-1) : null;
        const transform = own?.finished ? own.keyframes.at(-1).transform : el.style.transform;
        const x = Number(String(transform || '').match(/^translateX\((-?[\d.]+)px\)$/)?.[1] || 0);
        const left = getBaseLeft() + x;
        return { left, right: left + 120, top: 0, bottom: 26, width: 120, height: 26 };
    };
}

test('toggling reducedMotion true -> false mid-close avoids snap-right replay on reused tabs in _relayoutWithFlip', () => {
    const ctx = loadVm();
    const { vp } = stripFixture(ctx, 3);
    const t2 = vp.querySelector('.tab[data-tab="t2"]');
    const t3 = vp.querySelector('.tab[data-tab="t3"]');
    attachTransformAwareRect(t2, () => 122);
    attachTransformAwareRect(t3, () => 244);

    // Close t1 under reduced motion: followers snap inline to -122px.
    ctx._settingsConfig.animations = false;
    ctx.TabManager.closeTab('t1');
    assert.equal(t2.style.transform, 'translateX(-122px)');
    assert.equal(t3.style.transform, 'translateX(-122px)');
    assert.equal(t2._animateCalls.length, 0);
    assert.equal(t3._animateCalls.length, 0);

    // Toggle animations back ON mid-close and trigger _relayoutWithFlip on reused DOM nodes.
    ctx._settingsConfig.animations = true;
    ctx.TabManager._relayoutWithFlip();

    // _reholdStripSlides must cancel the stale inline hold BEFORE measuring pure layout
    // so from === -122 === to (inline fast path, zero WAAPI snap-right replay), and
    // _applyStripFlip must consume _stripSlideHeld.
    assert.equal(t2._animateCalls.length, 0, 't2 stays on near-equal inline fast path without WAAPI replay');
    assert.equal(t3._animateCalls.length, 0, 't3 stays on near-equal inline fast path without WAAPI replay');
    assert.equal(t2.style.transform, 'translateX(-122px)', 't2 keeps exact -122px hold');
    assert.equal(t3.style.transform, 'translateX(-122px)', 't3 keeps exact -122px hold');
    assert.equal(t2._stripSlideHeld, false, 't2 _stripSlideHeld consumed by _applyStripFlip');
    assert.equal(t3._stripSlideHeld, false, 't3 _stripSlideHeld consumed by _applyStripFlip');
});

test('toggling reducedMotion true -> false before renameKeep render/doRemove settles cleanly with zero FLIP bounce or leaked hold', () => {
    const ctx = loadVm();
    const { vp, addBtn, menuBtn } = stripFixture(ctx, 3);
    trackRebuiltTabs(ctx, 120);

    // Stage t2 as a kept rename node with a prior unrelated inline transform and
    // dynamic layout position (122px while t1 exists, 0px once t1 is removed).
    const t2 = vp.querySelector('.tab[data-tab="t2"]');
    const input = ctx.document.createElement('input');
    input.className = 'tab-rename-input';
    t2.appendChild(input);
    t2.style.transform = 'rotate(5deg)';
    ctx.TabManager._renamingTabId = 't2';
    attachTransformAwareRect(t2, () => (vp.querySelector('.tab[data-tab="t1"]') ? 122 : 0));

    // Close t1 under reduced motion -> t2 snaps inline to -122px (visual left = 0).
    ctx._settingsConfig.animations = false;
    ctx.TabManager.closeTab('t1');
    assert.equal(t2.style.transform, 'translateX(-122px)');
    assert.equal(t2._animateCalls.length, 0);

    // Flip reduced motion OFF mid-close: intermediate render must keep t2 at -122px
    // without a +122px snap-right or WAAPI replay.
    ctx._settingsConfig.animations = true;
    ctx.TabManager.render();
    assert.equal(vp.querySelector('.tab[data-tab="t2"]'), t2, 'renameKeep node reused across render');
    assert.equal(t2.style.transform, 'translateX(-122px)', 'renameKeep holds -122px on mid-close render');
    assert.equal(t2._animateCalls.length, 0, 'no WAAPI replay on renameKeep mid-close render');
    assert.equal(t2._stripSlideHeld, false, 'renameKeep _stripSlideHeld consumed');

    // Final doRemove while animations are ON: _applyStripFlip cancels t2's stale hold
    // BEFORE getBoundingClientRect() so r.left=0 matches prev=0 (dx=0), restoring
    // prior 'rotate(5deg)' with zero +122px FLIP bounce and zero leaked WeakMap hold.
    ctx.__tq.advance(200);
    assert.equal(vp.querySelector('.tab[data-tab="t2"]'), t2, 'renameKeep node reused across final settle');
    assert.equal(t2._animateCalls.length, 0, 'zero +122px FLIP bounce on renameKeep final settle');
    assert.equal(t2.style.transform, 'rotate(5deg)', 'prior unrelated inline transform restored on settle');
    assert.equal(t2._stripSlideHeld, false, 'renameKeep _stripSlideHeld cleared on settle');
    assert.equal(addBtn.style.transform, '', 'addBtn cleared on settle');
    assert.equal(menuBtn.style.transform, '', 'menuBtn cleared on settle');

    // Confirm WeakMap entry was removed (a subsequent cancel does not clobber a new transform).
    t2.style.transform = 'scale(0.95)';
    ctx._cancelStripSlides(t2);
    assert.equal(t2.style.transform, 'scale(0.95)', 'no leaked inline-hold WeakMap entry');

    // Also cover _applyStripFlip with prevRects=null and dx===0 while animations are ON:
    // both paths must still cancel stale inline holds and consume _stripSlideHeld.
    const ctx2 = loadVm();
    const f2 = stripFixture(ctx2, 3);
    const tab2 = f2.vp.querySelector('.tab[data-tab="t2"]');
    attachTransformAwareRect(tab2, () => 122);
    ctx2._settingsConfig.animations = false;
    ctx2.TabManager.closeTab('t1');
    assert.equal(tab2.style.transform, 'translateX(-122px)');

    ctx2._settingsConfig.animations = true;
    ctx2.TabManager._closingTabs.clear();
    ctx2.TabManager._applyStripFlip(f2.vp, null);
    assert.equal(tab2.style.transform, '', 'prevRects=null still cancels stale inline hold');
    assert.equal(tab2._animateCalls.length, 0, 'prevRects=null invokes zero WAAPI');

    // Re-arm an owned inline hold and call _applyStripFlip with dx === 0.
    ctx2._settingsConfig.animations = false;
    ctx2.TabManager.closeTab('t1');
    assert.equal(tab2.style.transform, 'translateX(-122px)');
    ctx2._settingsConfig.animations = true;
    ctx2.TabManager._closingTabs.clear();
    ctx2.TabManager._applyStripFlip(f2.vp, new Map([['t2', 122]]));
    assert.equal(tab2.style.transform, '', 'dx===0 cancels stale inline hold before layout read');
    assert.equal(tab2._animateCalls.length, 0, 'dx===0 invokes zero WAAPI');
});

test('_captureStripRects returns null without layout reads under reduced motion, and _reholdStripButtonSlides retires obsolete holds when entering overflow', () => {
    for (const [label, enableReducedMotion] of REDUCED_MOTION_TRIGGERS.slice(0, 2)) {
        const ctx = loadVm();
        const { vp, addBtn, menuBtn } = stripFixture(ctx, 3);
        let rectCalls = 0;
        for (const el of [...vp.querySelectorAll('.tab'), addBtn, menuBtn]) {
            el.getBoundingClientRect = () => {
                rectCalls += 1;
                return { left: 0, right: 120, top: 0, bottom: 26, width: 120, height: 26 };
            };
        }
        enableReducedMotion(ctx);
        assert.equal(ctx.TabManager._captureStripRects(vp), null, `${label}: _captureStripRects returns null`);
        assert.equal(rectCalls, 0, `${label}: zero getBoundingClientRect() calls under reduced motion`);
    }

    // Transitioning from sparse into overflow mid-close retires button holds immediately.
    const ctx = loadVm();
    const { bar, addBtn, menuBtn } = stripFixture(ctx, 3);
    ctx._settingsConfig.animations = false;
    ctx.TabManager.closeTab('t1');
    assert.equal(addBtn.style.transform, 'translateX(-122px)', 'sparse close sets inline button hold');
    assert.equal(menuBtn.style.transform, 'translateX(-122px)', 'sparse close sets inline menu hold');

    bar.classList.add('tabbar-overflow');
    ctx.TabManager._reholdStripButtonSlides(ctx.document.getElementById('tab-viewport'), null);
    assert.equal(addBtn.style.transform, '', 'entering overflow retires stale addBtn hold immediately');
    assert.equal(menuBtn.style.transform, '', 'entering overflow retires stale menuBtn hold immediately');
});

test('_stripSlideOffset reads cached inline offset without calling getComputedStyle during reduced-motion bursts', () => {
    const ctx = loadVm();
    const { vp, addBtn, menuBtn } = stripFixture(ctx, 4);
    ctx._settingsConfig.animations = false;
    let transformReads = 0;
    let matrixValue = 'none';
    ctx.getComputedStyle = () => ({
        get transform() {
            transformReads += 1;
            return matrixValue;
        },
    });
    ctx.DOMMatrixReadOnly = class {
        constructor(t) {
            const m = /^matrix\(1, 0, 0, 1, (-?[\d.]+), 0\)$/.exec(String(t || ''));
            this.e = m ? Number(m[1]) : 0;
        }
    };

    ctx.TabManager.closeTab('t1');
    const readsAfterFirst = transformReads;
    assert.equal(readsAfterFirst, 5, 'initial close checks computed transform once for each unheld follower and button');

    ctx.TabManager.closeTab('t2');
    assert.equal(transformReads, readsAfterFirst,
        'second burst close reads cached inline offset from _stripInlineHolds without getComputedStyle transform reads');
    const t3 = vp.querySelector('.tab[data-tab="t3"]');
    assert.equal(t3.style.transform, 'translateX(-244px)');
    assert.equal(addBtn.style.transform, 'translateX(-244px)');
    assert.equal(menuBtn.style.transform, 'translateX(-244px)');

    // External inline overwrite invalidates the cached offset and falls back to getComputedStyle.
    t3.style.transform = 'translateX(-17px)';
    matrixValue = 'matrix(1, 0, 0, 1, -17, 0)';
    assert.equal(ctx._stripSlideOffset(t3), -17, 'overwritten transform falls back to computed style');
    assert.equal(transformReads, readsAfterFirst + 1);
});
