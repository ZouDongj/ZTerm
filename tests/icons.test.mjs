// ZTerm - inline SVG icon registry tests (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { iconSvg, ICONS, FILLED_ICONS, DUOTONE_ICONS } = require('../src/renderer/icons.js');

// Names the UI depends on (see src/renderer/icons.js and its call sites)
const REQUIRED = [
    'terminal', 'zap', 'settings', 'folder', 'folder-plus', 'upload',
    'arrow-up', 'arrow-down', 'arrow-up-down', 'key', 'lock', 'plus',
    'bell', 'rotate-ccw', 'eye', 'check', 'x',
    // collected from the hand-written inline SVGs (icon normalization batch)
    'chevron-left', 'pin', 'info', 'copy', 'download', 'search', 'more-vertical',
    // window-control buttons in the titlebar (minus/square + x; the restore
    // state reuses copy's overlapping rectangles)
    'minus', 'square',
];

test('ICONS 包含全部所需图标名', () => {
    REQUIRED.forEach(name => {
        assert.ok(ICONS[name] !== undefined, `missing icon: ${name}`);
    });
});

test('ICONS 每个值都是非空 path 数据', () => {
    Object.keys(ICONS).forEach(name => {
        assert.equal(typeof ICONS[name], 'string', `not a string: ${name}`);
        assert.ok(ICONS[name].length > 0, `empty path data: ${name}`);
        assert.ok(/[/>]/.test(ICONS[name]), `no path markup: ${name}`);
    });
});

test('iconSvg 输出与既有内联 SVG 同格式', () => {
    const svg = iconSvg('chevron-right', 14);
    assert.ok(svg.startsWith('<svg'), 'must start with <svg');
    assert.ok(svg.includes('stroke="currentColor"'), 'must inherit text color');
    assert.ok(svg.includes('width="14"') && svg.includes('height="14"'), 'size applied');
    assert.ok(svg.includes('viewBox="0 0 24 24"'), '24x24 viewBox');
    assert.ok(svg.endsWith('</svg>'), 'closed svg tag');
});

test('iconSvg 默认尺寸 14，未知图标返回空串', () => {
    assert.ok(iconSvg('folder').includes('width="14"'));
    assert.equal(iconSvg('no-such-icon', 14), '');
});

test('填充条目以 fill="currentColor" 渲染且不带描边属性', () => {
    ['folder-filled', 'file-filled'].forEach(name => {
        assert.ok(FILLED_ICONS[name] !== undefined, `missing filled icon: ${name}`);
        assert.ok(FILLED_ICONS[name].length > 0 && /[/>]/.test(FILLED_ICONS[name]), `no path markup: ${name}`);
        const svg = iconSvg(name, 12);
        assert.ok(svg.includes('width="12"') && svg.includes('height="12"'), `size applied: ${name}`);
        assert.ok(svg.includes('fill="currentColor"'), `must fill with currentColor: ${name}`);
        assert.ok(svg.includes('stroke="none"'), `must disable stroke: ${name}`);
        assert.ok(!svg.includes('stroke-width'), `filled icons carry no stroke-width: ${name}`);
    });
});

test('描边条目仍走 fill="none" + stroke 渲染', () => {
    const svg = iconSvg('chevron-right', 15);
    assert.ok(svg.includes('fill="none"') && svg.includes('stroke="currentColor"'));
    assert.ok(!svg.includes('stroke="none"'));
});

test('object icons use translucent duotone from 14px up and fall back to line strokes below 14px', () => {
    const big = iconSvg('server', 18);
    assert.ok(big.includes('fill="currentColor"') && big.includes('stroke="none"'));
    assert.ok(big.includes('fill-opacity=".16"'), 'translucent rack bay tint plate');
    assert.ok(big.includes('stroke="currentColor"'), 'full-opacity rack outline and vent strokes');
    assert.ok(!big.includes('stroke-width="2"'), 'not the line glyph at 18px');
    const small = iconSvg('server', 12);
    assert.ok(small.includes('stroke-width="2"'), 'micro size keeps the line glyph');
});

function assertDuotoneLegible(name, body) {
    assert.ok(!/<mask\b|\bid\s*=/i.test(body), `${name} must not emit mask or duplicate DOM IDs`);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\s*\(/i.test(body), `${name} must stay theme-agnostic (currentColor only)`);

    const tags = [...body.matchAll(/<([a-z]+)\b([^>]*)\/?>/gi)];
    assert.ok(tags.length > 0, `${name} must contain SVG shape elements`);

    let sawHighOpacityFillBase = false;
    let sawLowOpacityTint = false;
    for (const [, tag, attrs] of tags) {
        // Anchor attribute names with start/whitespace so opacity="..." never
        // matches the tail of fill-opacity="..." or stroke-opacity="...".
        const fillMatch = /(?:^|\s)fill="([^"]+)"/i.exec(attrs);
        const fillNone = fillMatch && fillMatch[1] === 'none';
        const opMatch = /(?:^|\s)opacity="([^"]+)"/i.exec(attrs);
        const fillOpMatch = /(?:^|\s)fill-opacity="([^"]+)"/i.exec(attrs);
        const strokeOpMatch = /(?:^|\s)stroke-opacity="([^"]+)"/i.exec(attrs);
        const elemOpacity = opMatch ? parseFloat(opMatch[1]) : 1;
        const fillOpacity = fillNone ? 0 : (fillOpMatch ? parseFloat(fillOpMatch[1]) : 1) * elemOpacity;
        const strokeOpacity = strokeOpMatch ? parseFloat(strokeOpMatch[1]) : elemOpacity;

        // Detect the source-over alpha-addition bug: drawing a low-opacity
        // detail on top of an already-painted high-opacity (>=0.5) base.
        if (sawHighOpacityFillBase) {
            const detailOpacity = fillNone ? strokeOpacity : Math.min(fillOpacity, strokeOpacity);
            assert.ok(
                detailOpacity >= 0.5,
                `${name} draws low-opacity <${tag}> (${detailOpacity}) over a high-opacity same-color base`,
            );
        }
        if (!fillNone && fillOpacity > 0 && fillOpacity <= 0.35) {
            sawLowOpacityTint = true;
        }
        if (!fillNone && fillOpacity >= 0.5) {
            sawHighOpacityFillBase = true;
        }
    }
    assert.ok(sawLowOpacityTint, `${name} must use a translucent tint plate (fill-opacity <= 0.35)`);
}

test('DUOTONE_ICONS never composites low-opacity interior details over a high-opacity same-color base', () => {
    const names = Object.keys(DUOTONE_ICONS);
    assert.ok(names.length >= 10, 'duotone registry retains all object icons');
    for (const name of names) {
        assertDuotoneLegible(name, DUOTONE_ICONS[name]);
    }
    // Self-check: a 0.55 fill-opacity base under a 0.28 stroke must be caught.
    assert.throws(
        () => assertDuotoneLegible(
            'synthetic-bad',
            '<rect x="2" y="2" width="20" height="20" fill-opacity=".55"/><path d="M6 12h12" fill="none" stroke="currentColor" opacity=".28"/>',
        ),
        /low-opacity/,
    );
});
