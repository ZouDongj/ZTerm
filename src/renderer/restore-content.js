// ZTerm - restart-restore content capture/replay pure logic (no DOM
// dependency, dual-exported as browser global + CommonJS so node:test can
// import it).

// UTF-16 code units per tab; bounds the lastTabs payload written every 15s.
const MAX_CONTENT_TAIL = 131072;

// Safe replay geometry bounds. Clamping protects terminal allocation against
// corrupt config values or pathological single-line CR payloads.
const MIN_REPLAY_COLS = 2;
const MAX_REPLAY_COLS = 512;
const MIN_REPLAY_ROWS = 1;
const MAX_REPLAY_ROWS = 200;
const DEFAULT_REPLAY_COLS = 80;
const MAX_REPLAY_RECENT_LINES = 64;

function normalizeReplayCols(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const cols = Math.floor(value);
    if (cols < MIN_REPLAY_COLS) return null;
    return Math.min(MAX_REPLAY_COLS, cols);
}

function normalizeReplayRows(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const rows = Math.floor(value);
    if (rows < MIN_REPLAY_ROWS) return null;
    return Math.min(MAX_REPLAY_ROWS, rows);
}

// Conservative East Asian / emoji display-width fallback used only when the
// renderer's unicode-width provider is not loaded (pure unit tests).
function _fallbackCharWidth(cp) {
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
    if (cp < 0x1100) return 1;
    if (
        (cp >= 0x1100 && cp <= 0x115f)
        || cp === 0x2329 || cp === 0x232a
        || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
        || (cp >= 0xac00 && cp <= 0xd7a3)
        || (cp >= 0xf900 && cp <= 0xfaff)
        || (cp >= 0xfe10 && cp <= 0xfe19)
        || (cp >= 0xfe30 && cp <= 0xfe6f)
        || (cp >= 0xff00 && cp <= 0xff60)
        || (cp >= 0xffe0 && cp <= 0xffe6)
        || (cp >= 0x1f300 && cp <= 0x1f64f)
        || (cp >= 0x1f680 && cp <= 0x1f6ff)
        || (cp >= 0x1f900 && cp <= 0x1f9ff)
        || (cp >= 0x1fa70 && cp <= 0x1faff)
        || (cp >= 0x20000 && cp <= 0x2fffd)
        || (cp >= 0x30000 && cp <= 0x3fffd)
    ) return 2;
    return 1;
}

function _csiParam(params, index, fallback) {
    if (!params) return fallback;
    const parts = params.split(';');
    if (index >= parts.length || !parts[index]) return fallback;
    const n = parseInt(parts[index], 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Estimate the minimum column width needed so in-place line redraws (e.g.
// yum/dnf/rpm/curl progress bars using bare CR, CHA, CUB, or CUU/CPL) do not
// wrap prematurely and leave duplicated fragments across rows during replay.
// Plain lines terminated by CRLF/LF do not inflate the width.
function inferReplayCols(text, charWidth) {
    if (typeof text !== 'string' || !text) return 0;
    const widthOf = typeof charWidth === 'function'
        ? charWidth
        : (typeof globalThis !== 'undefined' && typeof globalThis.__unicodeWidth?.wcwidth === 'function'
            ? globalThis.__unicodeWidth.wcwidth
            : _fallbackCharWidth);
    let inferred = 0;
    let col = 0;
    let lineMaxCol = 0;
    let savedCol = 0;
    let lastCharWidth = 0;
    const recentLineWidths = [];

    const record = (width) => {
        if (width > inferred) inferred = Math.min(MAX_REPLAY_COLS, width);
    };
    const pushLineWidth = (width) => {
        recentLineWidths.push(width);
        if (recentLineWidths.length > MAX_REPLAY_RECENT_LINES) recentLineWidths.shift();
    };

    let i = 0;
    while (i < text.length) {
        const code = text.charCodeAt(i);
        if (code === 0x1b) {
            const next = text[i + 1];
            if (next === '[') {
                const start = i + 2;
                i = start;
                while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x3f) i++;
                const finalCode = text.charCodeAt(i);
                if (finalCode >= 0x40 && finalCode <= 0x7e) {
                    const params = text.slice(start, i);
                    const final = text[i++];
                    const prevCharWidth = lastCharWidth;
                    lastCharWidth = 0;
                    if (/^[\d;]*$/.test(params)) {
                        if (final === 'G' || final === '`') {
                            const target = Math.max(0, _csiParam(params, 0, 1) - 1);
                            if (target < col) record(lineMaxCol);
                            if (target > 0) record(target + 1);
                            col = target;
                            if (col > lineMaxCol) lineMaxCol = col;
                        } else if (final === 'H' || final === 'f') {
                            const targetCol = Math.max(0, _csiParam(params, 1, 1) - 1);
                            if (lineMaxCol > 0) {
                                record(lineMaxCol);
                                pushLineWidth(lineMaxCol);
                            }
                            if (targetCol > 0) record(targetCol + 1);
                            col = targetCol;
                            lineMaxCol = targetCol;
                        } else if (final === 'A' || final === 'F') {
                            const n = _csiParam(params, 0, 1);
                            record(lineMaxCol);
                            const lookback = Math.min(n, recentLineWidths.length);
                            for (let k = recentLineWidths.length - lookback; k < recentLineWidths.length; k++) {
                                record(recentLineWidths[k]);
                            }
                            if (final === 'F') {
                                col = 0;
                                lineMaxCol = 0;
                            } else {
                                lineMaxCol = col;
                            }
                        } else if (final === 'C' || final === 'a') {
                            col = Math.min(MAX_REPLAY_COLS, col + _csiParam(params, 0, 1));
                            if (col > lineMaxCol) lineMaxCol = col;
                        } else if (final === 'D') {
                            if (col > 0) record(lineMaxCol);
                            col = Math.max(0, col - _csiParam(params, 0, 1));
                        } else if (final === 'E') {
                            pushLineWidth(lineMaxCol);
                            col = 0;
                            lineMaxCol = 0;
                        } else if (final === 'B' || final === 'e') {
                            pushLineWidth(lineMaxCol);
                            lineMaxCol = col;
                        } else if (final === 'b') {
                            if (prevCharWidth > 0) {
                                col = Math.min(MAX_REPLAY_COLS, col + prevCharWidth * _csiParam(params, 0, 1));
                                if (col > lineMaxCol) lineMaxCol = col;
                            }
                        } else if (final === 's') {
                            savedCol = col;
                        } else if (final === 'u') {
                            if (savedCol < col) record(lineMaxCol);
                            col = savedCol;
                            if (col > lineMaxCol) lineMaxCol = col;
                        } else if (final === 'J') {
                            const mode = params ? parseInt(params.split(';')[0], 10) : 0;
                            if (mode === 2 || mode === 3) {
                                recentLineWidths.length = 0;
                                lineMaxCol = 0;
                            }
                        }
                    } else if (params === '?1049' && (final === 'h' || final === 'l')) {
                        recentLineWidths.length = 0;
                        col = 0;
                        lineMaxCol = 0;
                    }
                } else {
                    lastCharWidth = 0;
                }
                continue;
            }
            lastCharWidth = 0;
            if (next && ']PX^_'.includes(next)) {
                const isOsc = next === ']';
                i += 2;
                while (i < text.length) {
                    const c = text.charCodeAt(i++);
                    if ((isOsc && c === 7) || c === 0x9c || c === 0x18 || c === 0x1a) break;
                    if (c === 0x1b && text[i] === '\\') { i++; break; }
                }
                continue;
            }
            const escStart = ++i;
            while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
            const finalCode = text.charCodeAt(i);
            if (finalCode >= 0x30 && finalCode <= 0x7e) {
                const noIntermediates = i === escStart;
                const final = text[i++];
                if (noIntermediates) {
                    if (final === '7') savedCol = col;
                    else if (final === '8') {
                        if (savedCol < col) record(lineMaxCol);
                        col = savedCol;
                        if (col > lineMaxCol) lineMaxCol = col;
                    } else if (final === 'E') {
                        pushLineWidth(lineMaxCol);
                        col = 0;
                        lineMaxCol = 0;
                    } else if (final === 'D') {
                        pushLineWidth(lineMaxCol);
                        lineMaxCol = col;
                    } else if (final === 'M') {
                        record(lineMaxCol);
                        if (recentLineWidths.length > 0) record(recentLineWidths[recentLineWidths.length - 1]);
                    }
                }
            }
            continue;
        }
        if (code === 0x0d) {
            lastCharWidth = 0;
            let look = i + 1;
            while (look < text.length && text.charCodeAt(look) === 0x0d) look++;
            const followedByNewline = look >= text.length || text.charCodeAt(look) === 0x0a;
            if (!followedByNewline && lineMaxCol > 0) {
                record(lineMaxCol);
                lineMaxCol = 0;
            }
            col = 0;
            i = look;
            continue;
        }
        if (code === 0x0a || code === 0x0b || code === 0x0c) {
            lastCharWidth = 0;
            pushLineWidth(lineMaxCol);
            lineMaxCol = col;
            i++;
            continue;
        }
        if (code === 0x08) {
            lastCharWidth = 0;
            if (col > 0) {
                record(lineMaxCol);
                col -= 1;
            }
            i++;
            continue;
        }
        if (code === 0x09) {
            lastCharWidth = 0;
            col = Math.min(MAX_REPLAY_COLS, (Math.floor(col / 8) + 1) * 8);
            if (col > lineMaxCol) lineMaxCol = col;
            i++;
            continue;
        }
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
            lastCharWidth = 0;
            i++;
            continue;
        }
        const cp = text.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        const w = widthOf(cp);
        lastCharWidth = w > 0 ? w : 0;
        if (w > 0) {
            col += w;
            if (col > lineMaxCol) lineMaxCol = col;
        }
    }
    return inferred;
}

// Resolve initial replay geometry before writing restored scrollback into a
// fresh Terminal. Stored capture dimensions take precedence over the current
// viewport and are used verbatim (never widened by inferred redraw width,
// which would break wrapped shell command editing at the saved width).
// Inferred in-place redraw widths apply only to legacy saves lacking stored
// dimensions.
function resolveReplayDimensions({ savedCols, savedRows, viewportCols, viewportRows, replay, charWidth } = {}) {
    const normSavedCols = normalizeReplayCols(savedCols);
    const normSavedRows = normalizeReplayRows(savedRows);
    const normViewportCols = normalizeReplayCols(viewportCols);
    const normViewportRows = normalizeReplayRows(viewportRows);
    let cols = null;
    if (normSavedCols !== null) {
        cols = normSavedCols;
    } else {
        const inferredCols = replay ? inferReplayCols(replay, charWidth) : 0;
        if (normViewportCols !== null) {
            cols = Math.min(MAX_REPLAY_COLS, Math.max(normViewportCols, inferredCols));
        } else if (inferredCols > DEFAULT_REPLAY_COLS) {
            cols = Math.min(MAX_REPLAY_COLS, inferredCols);
        }
    }
    const rows = normSavedRows !== null ? normSavedRows : normViewportRows;
    return { cols, rows };
}

// Append a raw output chunk to the captured tail. Chunk boundaries are NOT
// content boundaries: a line (or escape sequence) split across chunks must
// survive intact, so no per-chunk splitting is allowed — only a size-capped
// tail trim, advanced to the next line boundary so replay never starts
// mid-line. If the kept window contains no newline (one oversized line) the
// raw slice is kept as a liveness valve.
function appendContentTail(current, chunk, maxTail = MAX_CONTENT_TAIL) {
    const base = typeof current === 'string' ? current : '';
    if (typeof chunk !== 'string' || !chunk) return base;
    let next = base + chunk;
    if (next.length > maxTail) {
        next = next.slice(next.length - maxTail);
        // A raw cut can split a surrogate pair: a leading lone low surrogate
        // would render as one replacement glyph on replay. Chunks themselves
        // never split pairs (streaming TextDecoder), so only the cut edge
        // needs this guard.
        const first = next.charCodeAt(0);
        if (first >= 0xDC00 && first <= 0xDFFF) next = next.slice(1);
        const nl = next.indexOf('\n');
        if (nl >= 0 && nl < next.length - 1) next = next.slice(nl + 1);
    }
    return next;
}

// Legacy configs (pre-fix) stored content as an ARRAY of lines; join them
// exactly the way the old replay did, so old saves restore no worse than
// before. New saves store the raw string tail.
function normalizeRestoredContent(saved) {
    if (Array.isArray(saved)) return saved.filter(l => typeof l === 'string').join('\r\n');
    return typeof saved === 'string' ? saved : '';
}

// Alternate-screen balance: capture stops while the alt screen is active, so
// the tail can only contain a 1049h...1049l pair that arrived inside a single
// chunk — but the tail TRIM can cut between them, leaving an unmatched enter.
// Truncate at the last point where the forward balance sat at zero, so replay
// always ends on the normal screen. A stray EXIT whose enter was never
// captured (the common case: a vim/less session whose enter chunk was not
// captured while its exit chunk was) is REMOVED from the replay text: this
// xterm build's DECRST 1049 unconditionally restores the saved cursor, so
// replaying it would teleport the cursor to (0,0) and post-exit output would
// overwrite the restored history from the top. Balanced pairs are kept
// verbatim (their own DECSC makes the exit's cursor restore self-consistent).
// Cut offsets are tracked in the REBUILT string because removals shift them.
function truncateAtLastAltBalance(text) {
    if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
    const ENTER = '\x1b[?1049h';
    const EXIT = '\x1b[?1049l';
    let balance = 0;
    let out = '';
    let segStart = 0;
    let lastZeroOut = -1;
    let i = 0;
    while (i <= text.length) {
        const h = text.indexOf(ENTER, i);
        const l = text.indexOf(EXIT, i);
        if (h < 0 && l < 0) break;
        const useEnter = h >= 0 && (l < 0 || h < l);
        const pos = useEnter ? h : l;
        const tokenEnd = pos + (useEnter ? ENTER.length : EXIT.length);
        if (useEnter) {
            // Entering the alt screen from the normal one: everything before
            // this token is normal-screen content and is the fallback cut
            // point if the pair never closes.
            if (balance === 0) lastZeroOut = out.length + (pos - segStart);
            balance += 1;
        } else if (balance > 0) {
            balance -= 1;
            if (balance === 0) lastZeroOut = out.length + (tokenEnd - segStart);
        } else {
            // Stray exit with no captured enter: drop the token, keep both
            // sides of the text around it.
            out += text.slice(segStart, pos);
            segStart = tokenEnd;
        }
        i = tokenEnd;
    }
    out += text.slice(segStart);
    return balance > 0 && lastZeroOut >= 0 ? out.slice(0, lastZeroOut) : out;
}

// State-reset epilogue: the tail can end mid-SGR (color leak), after a HIDE
// (invisible cursor), with mouse/bracketed-paste modes left on by a killed
// TUI, in an alternate charset, or inside a DECSTBM scroll region. Every
// sequence below is verified safe on the vendored xterm build when already in
// the reset state (no-ops). DECRST 1049 is deliberately absent (see
// truncateAtLastAltBalance). ?2026l is unimplemented in this build (parsed,
// ignored) and kept for future vendor refreshes. Resetting charsets and SGR
// before ESC 7 / CSI r / ESC 8 ensures DECSC snapshots clean default state,
// while DECSTBM stays wrapped in save/restore because bare CSI r homes the
// cursor on this build.
const REPLAY_EPILOGUE = '\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l'
    + '\x1b(B\x1b)B\x1b*B\x1b+B\x0f\x1b[0m'
    + '\x1b7\x1b[r\x1b8'
    + '\x1b[?25h\r\n';

// Saved output is an untrusted protocol stream, not a display snapshot.
// Reconstruct only text and rendering controls: SGR, cursor/erase/scroll/tab
// operations, character sets, and cursor visibility / balanced alt screens.
// OSC (including titles, links, colors and clipboard), control strings, bells,
// queries, window operations and input modes are deliberately not restored.
// Scan the complete bounded tail, so chunk boundaries cannot hide a sequence;
// incomplete controls are dropped before the epilogue and next live output.
function displayOnlyReplay(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const code = text.charCodeAt(i);
        const escape = code === 0x1b;
        const next = escape ? text[i + 1] : '';
        const csi = next === '[' || code === 0x9b;
        const osc = next === ']' || code === 0x9d;
        const controlString = osc || (escape && 'PX^_'.includes(next || '\0'))
            || [0x90, 0x98, 0x9e, 0x9f].includes(code);
        if (controlString) {
            i += escape ? 2 : 1;
            while (i < text.length) {
                const current = text.charCodeAt(i++);
                if ((osc && current === 7) || current === 0x9c || current === 0x18 || current === 0x1a) break;
                if (current === 0x1b && text[i] === '\\') { i++; break; }
            }
            continue;
        }
        if (csi) {
            const start = i + (escape ? 2 : 1);
            i = start;
            while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x3f) i++;
            const final = text.charCodeAt(i);
            if (final >= 0x40 && final <= 0x7e) {
                const body = text.slice(start, ++i);
                if (/^[\d;:]*m$/.test(body)
                    || /^[\d;]*[ABCDEFGHIJKLMPSTXZ`abdefgrsu]$/.test(body)
                    || /^\?(?:25|1049)[hl]$/.test(body)) out += '\x1b[' + body;
            }
            // A malformed sequence ends before the next character, which is
            // scanned again (especially ESC/C1 starting another sequence).
            continue;
        }
        if (escape) {
            const start = ++i;
            while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
            const final = text.charCodeAt(i);
            if (final >= 0x30 && final <= 0x7e) {
                const body = text.slice(start, ++i);
                if (/^[78DEHM]$/.test(body) || /^[()*+\-.\/][0-9A-Za-z]$/.test(body)) out += '\x1b' + body;
            }
            continue;
        }
        i++;
        if (code === 0x84) out += '\x1bD';
        else if (code === 0x85) out += '\x1bE';
        else if (code === 0x88) out += '\x1bH';
        else if (code === 0x8d) out += '\x1bM';
        else if ((code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) || (code >= 8 && code <= 15)) out += text[i - 1];
    }
    return out;
}

// Build the bytes written into the fresh terminal on restore. Empty content
// replays nothing (no lone epilogue polluting a clean shell banner).
function replayPayload(saved) {
    const tail = appendContentTail('', normalizeRestoredContent(saved));
    const text = truncateAtLastAltBalance(displayOnlyReplay(tail));
    return text ? text + REPLAY_EPILOGUE : '';
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        appendContentTail, normalizeRestoredContent, truncateAtLastAltBalance,
        displayOnlyReplay, replayPayload, REPLAY_EPILOGUE, MAX_CONTENT_TAIL,
        MIN_REPLAY_COLS, MAX_REPLAY_COLS, MIN_REPLAY_ROWS, MAX_REPLAY_ROWS, DEFAULT_REPLAY_COLS,
        normalizeReplayCols, normalizeReplayRows, inferReplayCols, resolveReplayDimensions,
    };
}
