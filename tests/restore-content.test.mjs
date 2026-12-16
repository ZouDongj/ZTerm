// ZTerm - restart-restore content capture/replay pure-logic unit tests (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    appendContentTail, normalizeRestoredContent, truncateAtLastAltBalance,
    displayOnlyReplay, replayPayload, buildReplayPlan, REPLAY_EPILOGUE, MAX_CONTENT_TAIL,
} = require('../src/renderer/restore-content.js');
const { installOn: installUnicodeWidth } = require('../src/renderer/unicode-width.js');

async function renderInXterm(t, input, { cols = 80, rows = 24 } = {}) {
    require('../src/vendor/xterm.js');
    const segments = Array.isArray(input) ? input : [{ cols, text: input }];
    const term = new globalThis.TabbyXterm.Terminal({
        cols: segments[0]?.cols ?? cols, rows, scrollback: 100, allowProposedApi: true,
    });
    installUnicodeWidth(term);
    t.after(() => term.dispose());
    const replies = [];
    term.onData(data => replies.push(data));
    for (let idx = 0; idx < segments.length; idx++) {
        if (idx > 0 && segments[idx].cols && segments[idx].cols !== term.cols) {
            term.resize(segments[idx].cols, term.rows);
        }
        await new Promise(resolve => term.write(segments[idx].text, resolve));
    }
    const lines = [];
    const buf = term.buffer.active;
    for (let y = 0; y < buf.length; y++) {
        const line = buf.getLine(y);
        const text = line ? line.translateToString(true) : '';
        if (text) lines.push(text);
    }
    return { lines, replies };
}

// ── appendContentTail: chunk boundaries are not line boundaries ──

test('append: a line split across chunks survives intact (issue #14 regression)', () => {
    let tail = appendContentTail('', 'ec');
    tail = appendContentTail(tail, 'ho te');
    tail = appendContentTail(tail, 'st\r\n');
    assert.equal(tail, 'echo test\r\n');
});

test('append: per-keystroke echo chunks never become one line per character', () => {
    let tail = '';
    for (const ch of ['e', 'c', 'h', 'o', ' ', 't', 'e', 'st']) {
        tail = appendContentTail(tail, ch);
    }
    assert.equal(tail, 'echo test');
});

test('append: empty or invalid chunks leave the tail untouched', () => {
    assert.equal(appendContentTail('ab', ''), 'ab');
    assert.equal(appendContentTail('ab', null), 'ab');
    assert.equal(appendContentTail('ab', undefined), 'ab');
    assert.equal(appendContentTail(undefined, 'x'), 'x');
    assert.equal(appendContentTail(null, 'y'), 'y');
});

test('append: over-cap trim keeps length bounded and starts after a newline', () => {
    const maxTail = 40;
    let tail = appendContentTail('x'.repeat(30) + '\n', 'y'.repeat(30), maxTail);
    assert.ok(tail.length <= maxTail, `length ${tail.length} <= ${maxTail}`);
    assert.equal(tail, 'y'.repeat(30));
});

test('append: over-cap window without any newline keeps the raw slice', () => {
    const maxTail = 40;
    const tail = appendContentTail('', 'a'.repeat(100), maxTail);
    assert.equal(tail.length, maxTail);
    assert.equal(tail, 'a'.repeat(maxTail));
});

// ── normalizeRestoredContent: legacy array saves ──

test('normalize: legacy line array joins exactly like the old replay', () => {
    assert.equal(normalizeRestoredContent(['a', 'b']), 'a\r\nb');
    assert.equal(normalizeRestoredContent(['a', 42, null, 'b']), 'a\r\nb');
    assert.equal(normalizeRestoredContent([]), '');
    assert.equal(normalizeRestoredContent('raw tail'), 'raw tail');
    assert.equal(normalizeRestoredContent(null), '');
    assert.equal(normalizeRestoredContent(42), '');
});

// ── replayPayload: replay bytes composition ──

test('replay: non-empty content ends with the exact state-reset epilogue', () => {
    const payload = replayPayload('some output\r\n');
    assert.equal(payload, 'some output\r\n' + REPLAY_EPILOGUE);
    assert.ok(payload.endsWith('\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l'
        + '\x1b(B\x1b)B\x1b*B\x1b+B\x0f\x1b[0m\x1b7\x1b[r\x1b8\x1b[?25h\r\n'));
});

test('replay: empty content replays nothing (no lone epilogue)', () => {
    assert.equal(replayPayload(''), '');
    assert.equal(replayPayload([]), '');
    assert.equal(replayPayload(null), '');
});

test('replay: content ending with cursor-hide is followed by cursor-show', () => {
    const payload = replayPayload('prompt> \x1b[?25l');
    const hide = payload.indexOf('\x1b[?25l');
    const show = payload.indexOf('\x1b[?25h');
    assert.ok(hide >= 0);
    assert.ok(show > hide);
});

test('replay: resets DECSTBM, G0-G3, SO, and saved SGR/charset without moving the prompt', async t => {
    require('../src/vendor/xterm.js');
    const term = new globalThis.TabbyXterm.Terminal({
        cols: 80, rows: 24, scrollback: 0, allowProposedApi: true,
    });
    t.after(() => term.dispose());
    const payload = replayPayload('\x1b[2;4r\x1b[3;5H\x1b[31m\x1b(0\x1b)0\x1b*0\x1b+0\x0e');
    await new Promise(resolve => term.write(payload, resolve));
    const core = term._core;
    const buffer = core._bufferService.buffer;
    assert.equal(buffer.scrollTop, 0, 'DECSTBM is reset to the full screen');
    assert.equal(buffer.scrollBottom, 23, 'DECSTBM is reset to the full screen');
    assert.equal(term.buffer.active.cursorY, 3, 'the reset must not home the live prompt');
    assert.equal(core._charsetService.glevel, 0, 'SI restores G0 after SO');
    assert.equal(core._charsetService.charset, undefined, 'the active G0 charset is ASCII again');
    assert.equal(core._charsetService._charsets[1], undefined, 'a G1 designation at the tail is reset');
    assert.equal(core._charsetService._charsets[2], undefined, 'a G2 designation at the tail is reset');
    assert.equal(core._charsetService._charsets[3], undefined, 'a G3 designation at the tail is reset');
    assert.equal(buffer.savedCharset, undefined, 'ESC 7 must save clean ASCII charset');
    assert.equal(buffer.savedCurAttrData.isFgDefault(), true, 'ESC 7 must save default SGR');
});

// ── truncateAtLastAltBalance: alternate-screen safety ──

test('alt-balance: balanced enter/exit pair inside the text is kept unchanged', () => {
    const text = 'pre\r\n\x1b[?1049hTUI frame\x1b[?1049lpost\r\n';
    assert.equal(truncateAtLastAltBalance(text), text);
});

test('alt-balance: trailing unmatched enter truncates at the last balanced point', () => {
    assert.equal(truncateAtLastAltBalance('pre\r\n\x1b[?1049hTUI junk'), 'pre\r\n');
    assert.equal(truncateAtLastAltBalance('\x1b[?1049h'), '');
});

test('alt-balance: stray exit (uncaptured enter) is stripped, content survives', () => {
    // A stray exit must NOT be replayed: this xterm build's DECRST 1049
    // unconditionally restores the saved cursor, teleporting it to (0,0) and
    // letting post-exit output overwrite the restored history from the top.
    const text = '\x1b[?1049lrestored text\r\n';
    assert.equal(truncateAtLastAltBalance(text), 'restored text\r\n');
    // Stray exit between balanced segments must not poison later balance, and
    // the balanced pair itself stays verbatim.
    const mixed = 'a\x1b[?1049l\r\nb\x1b[?1049hx\x1b[?1049lc\r\n';
    assert.equal(truncateAtLastAltBalance(mixed), 'a\r\nb\x1b[?1049hx\x1b[?1049lc\r\n');
});

test('replay: post-TUI output no longer overwrites pre-TUI history (stray exit)', () => {
    // The empirical review scenario: enter chunk not captured, exit chunk
    // captured (the common vim/less shape). The stray token must be gone.
    const tail = 'PS C:\\> vim file\r\n' + '\r\n\x1b[?1049l' + 'PS C:\\> echo done\r\n';
    const payload = replayPayload(tail);
    assert.ok(!payload.includes('\x1b[?1049l'), 'stray exit must be stripped');
    assert.ok(payload.startsWith('PS C:\\> vim file\r\n\r\nPS C:\\> echo done\r\n'));
});

// ── default cap sanity ──

test('append: default cap bounds the tail at MAX_CONTENT_TAIL', () => {
    let tail = '';
    // 3 oversized lines: the trim must drop whole leading lines, never land mid-line.
    const line = 'z'.repeat(MAX_CONTENT_TAIL / 2) + '\n';
    tail = appendContentTail(tail, line);
    tail = appendContentTail(tail, line);
    tail = appendContentTail(tail, line);
    assert.ok(tail.length <= MAX_CONTENT_TAIL);
    // The window starts 2 chars into line 2; the newline advance lands exactly at line 3.
    assert.equal(tail, line);
});

test('display replay retains ANSI rendering while removing requests and input modes', () => {
    const display = '\x1b[31mred\x1b[0m\r\n\x1b[2D\x1b[K\x1b7\x1b8\x1b(0line\x1b(B';
    assert.equal(displayOnlyReplay(display), display);
    const requests = '\x1b[6n\x1b[c\x1b[>0c\x1b[?25$p\x1b[18t\x1b[?2004h\x1b[>1u';
    assert.equal(displayOnlyReplay('before' + requests + 'after'), 'beforeafter');
});

test('display replay handles C1 strings, controls, cancellation and printable payload tails safely', () => {
    assert.equal(displayOnlyReplay('a\x9d52;c;?\x9cb\x90$qm\x9cc'), 'abc');
    assert.equal(displayOnlyReplay('a\x98ignored\x9cb\x9eignored\x9cc\x9fignored\x9cd'), 'abcd');
    assert.equal(displayOnlyReplay('\x9b31mred\x9b0m\x9b6n'), '\x1b[31mred\x1b[0m');
    assert.equal(displayOnlyReplay('a\x1b]2;old\x18b\x1bP$qm\x1ac'), 'abc');
    // Capture may start midway through a discarded control payload. It may
    // display as literal text, but its later controls still cannot execute.
    assert.equal(displayOnlyReplay('52;c;?\x07\x1b[6nvisible'), '52;c;?visible');
});

test('incomplete control tails cannot consume the epilogue or the next live output', () => {
    for (const tail of ['\x1b', '\x1b[', '\x1b[31;', '\x1b(', '\x1b]52;c;', '\x1bP$q', '\x9d52;c;', '\x9b31;']) {
        assert.equal(replayPayload('visible' + tail), 'visible' + REPLAY_EPILOGUE, JSON.stringify(tail));
    }
    assert.equal(displayOnlyReplay('a\x1b[12\x1b]52;c;?\x07b'), 'ab');
});

// ── Issue #104: CSI @ (ICH / insertChars) display-only replay support ──

test('display replay retains bare CSI @ (ICH) and C1 ICH while stripping non-bare variants', () => {
    // Allowed bare ICH forms (7-bit, multi-param, and C1 normalized to 7-bit CSI)
    assert.equal(
        displayOnlyReplay('a\x1b[@b\x1b[1@c\x1b[3@d\x1b[0@e\x1b[2;5@f\x1b[;5@g'),
        'a\x1b[@b\x1b[1@c\x1b[3@d\x1b[0@e\x1b[2;5@f\x1b[;5@g',
    );
    assert.equal(displayOnlyReplay('p\x9b1@q\x9b@r\x9b2;5@s'), 'p\x1b[1@q\x1b[@r\x1b[2;5@s');

    // Blocked non-bare forms: scrollLeft (SP @), private markers (? / >), colon subparams
    const blocked = '\x1b[1 @\x1b[?1@\x1b[>1@\x1b[1:2@\x9b1 @\x9b?1@';
    assert.equal(displayOnlyReplay('before' + blocked + 'after'), 'beforeafter');
});

test('replay: real xterm.js bash/readline mid-line edit parity with ICH (ASCII, CJK, C1, huge param)', async t => {
    const cases = [
        {
            name: 'mid-line DCH+BS delete followed by ICH insert (beta16 beta17 beta18)',
            raw: '$ echo beta16 beta17 beta18\x1b[8D' + '\x1b[1P\b'.repeat(5) + '\x1b[1@X\x1b[1@Y\x1b[1@Z\r\n',
            expected: ['$ echo beta16 XYZb beta18'],
        },
        {
            name: 'readline multi-char mid-line insertion (echo hello world -> beautiful)',
            raw: 'user@host:~$ echo hello world\x1b[5D'
                + 'beautiful '.split('').map(ch => '\x1b[1@' + ch).join('') + '\r\n',
            expected: ['user@host:~$ echo hello beautiful world'],
        },
        {
            name: 'CJK wide-char insertion via CSI 2@',
            raw: 'ab\b\x1b[2@中\r\n',
            expected: ['a中b'],
        },
        {
            name: 'omitted-param CSI @, multi-param CSI 2;5@ / ;5@, and C1 0x9b 1@',
            raw: 'xy\b\x1b[@1\r\npq\b\x9b1@2\r\nab\b\x1b[2;5@XY\r\ncd\b\x1b[;5@Z\r\n',
            expected: ['x1y', 'p2q', 'aXYb', 'cZd'],
        },
        {
            name: 'huge ICH parameter stays O(cols) with zero onData replies',
            raw: 'abcdef\x1b[3D\x1b[2147483647@Z\r\n',
            expected: ['abcZ'],
        },
    ];

    for (const c of cases) {
        const live = await renderInXterm(t, c.raw);
        const replayed = await renderInXterm(t, replayPayload(c.raw));
        assert.deepEqual(live.lines, c.expected, `${c.name}: live xterm output`);
        assert.deepEqual(replayed.lines, live.lines, `${c.name}: replay matches live xterm`);
        assert.deepEqual(replayed.replies, [], `${c.name}: replay emits zero onData replies`);
    }
});

test('buildReplayPlan: preserves exact segment-offset alignment after retained, C1-normalized, stripped, and split ICH sequences', async t => {
    // Seg 0 mixes bare ICH (\x1b[1@), C1 ICH (\x9b1@, expands 3 -> 4 chars), and
    // blocked scrollLeft (\x1b[1 @, shrinks 5 -> 0 chars) right before the segment boundary.
    const seg0 = 'ab\b\x1b[1@X\r\npq\b\x9b1@Y\x1b[1 @\r\n';
    const seg1 = 'after-ich\r\n';
    const plan = buildReplayPlan({
        content: seg0 + seg1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [
            { offset: 0, cols: 120 },
            { offset: seg0.length, cols: 80 },
        ],
    });
    assert.equal(plan.segments.length, 2);
    assert.equal(plan.segments[0].cols, 120);
    assert.equal(plan.segments[0].text, 'ab\b\x1b[1@X\r\npq\b\x1b[1@Y\r\n');
    assert.equal(plan.segments[1].cols, 80);
    assert.equal(plan.segments[1].text, seg1 + REPLAY_EPILOGUE);

    // Split ICH sequence across a corrupt segment boundary (\x1b[ in seg0, 1@ in seg1) stays atomic
    const split0 = 'ab\b\x1b[';
    const split1 = '1@Z\r\n';
    const splitPlan = buildReplayPlan({
        content: split0 + split1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [
            { offset: 0, cols: 120 },
            { offset: split0.length, cols: 80 },
        ],
    });
    assert.equal(splitPlan.segments.length, 2);
    assert.equal(splitPlan.segments[0].text, 'ab\b\x1b[1@', 'split ICH sequence is kept atomic in segment 0');
    assert.equal(splitPlan.segments[1].text, 'Z\r\n' + REPLAY_EPILOGUE);

    // End-to-end verification in real xterm.js across segment resize
    const rendered = await renderInXterm(t, plan.segments, { cols: plan.cols });
    assert.deepEqual(rendered.lines, ['aXb', 'pYq', 'after-ich']);
    assert.deepEqual(rendered.replies, []);
});
