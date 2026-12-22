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
const MAX_CONTENT_COL_SEGMENTS = 256;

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

function _csiModeParam(params) {
    if (!params) return 0;
    const first = params.split(';')[0];
    if (!first) return 0;
    const n = parseInt(first, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Estimate the minimum column width needed so in-place line redraws (e.g.
// yum/dnf/rpm/curl progress bars using bare CR, CHA, CUB, or CUU/CPL) do not
// wrap prematurely and leave duplicated fragments across rows during replay.
// Plain lines terminated by CRLF/LF do not inflate the width.
// Retained as a standalone helper/test utility; intentionally not invoked by
// `resolveReplayDimensions` to widen legacy saves lacking `contentCols`,
// because wrapped shell command editing lacks a soft-wrap model and can
// over-estimate width up to MAX_REPLAY_COLS (Issue #109).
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
                        } else if (final === '@') {
                            // ICH shifts trailing cells right on the active row; track the
                            // widened line so legacy replay does not truncate shifted chars.
                            if (lineMaxCol > col) {
                                lineMaxCol = Math.min(MAX_REPLAY_COLS, lineMaxCol + _csiParam(params, 0, 1));
                                record(lineMaxCol);
                            }
                        } else if (final === 'P') {
                            // DCH pulls trailing cells left; record the pre-delete peak and
                            // shrink lineMaxCol so delete+insert edits do not inflate width.
                            if (lineMaxCol > col) {
                                record(lineMaxCol);
                                lineMaxCol = Math.max(col, lineMaxCol - _csiParam(params, 0, 1));
                            }
                        } else if (final === 'X') {
                            // ECH clears [col, col + n); if that reaches or passes lineMaxCol,
                            // shrink lineMaxCol so later ICH does not inflate on erased cells.
                            if (lineMaxCol > col && col + _csiParam(params, 0, 1) >= lineMaxCol) {
                                record(lineMaxCol);
                                lineMaxCol = col;
                            }
                        } else if (final === 'K') {
                            const mode = _csiModeParam(params);
                            if (mode === 0) {
                                if (lineMaxCol > col) {
                                    record(lineMaxCol);
                                    lineMaxCol = col;
                                }
                            } else if (mode === 1) {
                                if (lineMaxCol <= col + 1) lineMaxCol = 0;
                            } else if (mode === 2) {
                                if (lineMaxCol > 0) record(lineMaxCol);
                                lineMaxCol = 0;
                            }
                        } else if (final === 's') {
                            savedCol = col;
                        } else if (final === 'u') {
                            if (savedCol < col) record(lineMaxCol);
                            col = savedCol;
                            if (col > lineMaxCol) lineMaxCol = col;
                        } else if (final === 'J') {
                            const mode = _csiModeParam(params);
                            if (mode === 0) {
                                if (lineMaxCol > col) {
                                    record(lineMaxCol);
                                    lineMaxCol = col;
                                }
                            } else if (mode === 1) {
                                recentLineWidths.length = 0;
                                if (lineMaxCol <= col + 1) lineMaxCol = 0;
                            } else if (mode === 2 || mode === 3) {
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
// viewport and are used verbatim. Legacy saves lacking stored `savedCols`
// fall back directly to `viewportCols` (or `null` when both are absent,
// letting xterm keep its default 80-col width until post-replay fit) and are
// never widened via `inferReplayCols`.
function resolveReplayDimensions({ savedCols, savedRows, viewportCols, viewportRows } = {}) {
    const normSavedCols = normalizeReplayCols(savedCols);
    const normSavedRows = normalizeReplayRows(savedRows);
    const normViewportCols = normalizeReplayCols(viewportCols);
    const normViewportRows = normalizeReplayRows(viewportRows);
    const cols = normSavedCols !== null ? normSavedCols : normViewportCols;
    const rows = normSavedRows !== null ? normSavedRows : normViewportRows;
    return { cols, rows };
}

// Trim raw captured output to at most `maxTail` UTF-16 code units, advancing
// past any split low surrogate and to the next newline boundary so replay
// never starts mid-line. Returns the kept tail and the exact number of dropped
// leading UTF-16 code units (`text.slice(dropped) === kept`).
function _trimContentTail(text, maxTail = MAX_CONTENT_TAIL) {
    if (typeof text !== 'string' || !text) return { text: '', dropped: 0 };
    const limit = typeof maxTail === 'number' && Number.isFinite(maxTail)
        ? Math.floor(maxTail)
        : MAX_CONTENT_TAIL;
    if (!(limit > 0)) return { text: '', dropped: text.length };
    if (text.length <= limit) return { text, dropped: 0 };
    let dropped = text.length - limit;
    let next = text.slice(dropped);
    // A raw cut can split a surrogate pair: a leading lone low surrogate
    // would render as one replacement glyph on replay. Chunks themselves
    // never split pairs (streaming TextDecoder), so only the cut edge
    // needs this guard.
    const first = next.charCodeAt(0);
    if (first >= 0xDC00 && first <= 0xDFFF) {
        next = next.slice(1);
        dropped += 1;
    }
    const nl = next.indexOf('\n');
    if (nl >= 0 && nl < next.length - 1) {
        next = next.slice(nl + 1);
        dropped += nl + 1;
    }
    return { text: next, dropped };
}

// Shared helpers for normalizing, comparing, and constructing `{ offset, cols, rows? }`
// capture geometry segments while preserving optional `rows` omission on legacy entries.
function _makeSegment(offset, cols, rows) {
    return rows !== null && rows !== undefined ? { offset, cols, rows } : { offset, cols };
}

function _segRows(seg) {
    return seg && seg.rows !== undefined ? seg.rows : null;
}

function _sameSegmentGeometry(seg, cols, rows) {
    return !!seg && seg.cols === cols && _segRows(seg) === rows;
}

// Enforce the `MAX_CONTENT_COL_SEGMENTS` cap on an already-coalesced array,
// keeping the active prefix plus the latest segments and coalescing if the new
// boundary matches `first`'s geometry.
function _boundColSegments(merged) {
    if (merged.length <= MAX_CONTENT_COL_SEGMENTS) return merged;
    const first = merged[0];
    const tail = merged.slice(-(MAX_CONTENT_COL_SEGMENTS - 1));
    if (tail[0] && _sameSegmentGeometry(tail[0], first.cols, _segRows(first))) {
        return [first, ...tail.slice(1)];
    }
    return [first, ...tail];
}

// Fast linear check verifying whether `segments` already satisfies all
// `normalizeColSegments` invariants for `contentLength` so the steady-state
// pty-output hot path avoids cloning and sorting.
function _isNormalizedColSegments(segments, contentLength) {
    if (!Array.isArray(segments)) return false;
    const len = segments.length;
    if (len === 0) return true;
    if (len > MAX_CONTENT_COL_SEGMENTS || !(contentLength > 0)) return false;
    let prevOffset = -1;
    let prevCols = -1;
    let prevRows = -1;
    for (let i = 0; i < len; i++) {
        const seg = segments[i];
        if (!seg || typeof seg !== 'object') return false;
        const offset = seg.offset;
        const cols = seg.cols;
        const rawRows = seg.rows;
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset <= prevOffset || offset >= contentLength) {
            return false;
        }
        if (typeof cols !== 'number' || !Number.isInteger(cols) || cols < MIN_REPLAY_COLS || cols > MAX_REPLAY_COLS) {
            return false;
        }
        let rows = null;
        if (rawRows !== undefined) {
            if (typeof rawRows !== 'number' || !Number.isInteger(rawRows) || rawRows < MIN_REPLAY_ROWS || rawRows > MAX_REPLAY_ROWS) {
                return false;
            }
            rows = rawRows;
        }
        if (cols === prevCols && rows === prevRows) {
            return false;
        }
        prevOffset = offset;
        prevCols = cols;
        prevRows = rows;
    }
    return true;
}

// Validate, sort, coalesce, and bound an array of `{ offset, cols, rows? }`
// capture geometry segments. Each surviving entry has an integer `offset` in
// `[0, contentLength)` (or `[0, Infinity)` when `contentLength` is omitted),
// a clamped `cols` via `normalizeReplayCols`, and an optional clamped `rows` via
// `normalizeReplayRows` (omitted when absent/invalid to match legacy saves).
// Duplicate offsets keep the later entry, consecutive identical `(cols, rows)`
// coalesce, and oversized arrays keep the active prefix plus the latest
// segments up to `MAX_CONTENT_COL_SEGMENTS`.
function normalizeColSegments(segments, contentLength) {
    if (!Array.isArray(segments) || segments.length === 0) return [];
    const hasLimit = typeof contentLength === 'number' && Number.isFinite(contentLength);
    const limit = hasLimit ? Math.floor(contentLength) : null;
    if (hasLimit && limit <= 0) return [];

    const valid = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg || typeof seg !== 'object') continue;
        const offset = seg.offset;
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) continue;
        if (hasLimit && offset >= limit) continue;
        const cols = normalizeReplayCols(seg.cols);
        if (cols === null) continue;
        const rows = normalizeReplayRows(seg.rows);
        valid.push({ offset, cols, rows, idx: i });
    }
    if (valid.length === 0) return [];

    valid.sort((a, b) => (a.offset - b.offset) || (a.idx - b.idx));

    const deduped = [];
    for (let i = 0; i < valid.length; i++) {
        const entry = valid[i];
        const last = deduped[deduped.length - 1];
        if (last && last.offset === entry.offset) {
            last.cols = entry.cols;
            last.rows = entry.rows;
        } else {
            deduped.push({ offset: entry.offset, cols: entry.cols, rows: entry.rows });
        }
    }

    const merged = [];
    for (let i = 0; i < deduped.length; i++) {
        const entry = deduped[i];
        const last = merged[merged.length - 1];
        if (last && _sameSegmentGeometry(last, entry.cols, entry.rows)) continue;
        merged.push(_makeSegment(entry.offset, entry.cols, entry.rows));
    }

    return _boundColSegments(merged);
}

// Shift already-normalized monotonic geometry segments in one linear pass (zero
// sort) after trimming `dropped` leading UTF-16 code units. Among segments at
// or before `dropped`, only the last one survives at offset 0 (coalesced with
// the first surviving shifted segment when `(cols, rows)` match).
function _shiftColSegments(segments, dropped, newLength) {
    if (!Array.isArray(segments) || segments.length === 0 || !(newLength > 0)) return [];
    if (!(dropped > 0)) return segments;
    let hasActive = false;
    let activeCols = null;
    let activeRows = null;
    const out = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const segRows = _segRows(seg);
        if (seg.offset <= dropped) {
            hasActive = true;
            activeCols = seg.cols;
            activeRows = segRows;
        } else {
            const nextOffset = seg.offset - dropped;
            if (nextOffset >= newLength) break;
            if (out.length === 0 && hasActive) {
                out.push(_makeSegment(0, activeCols, activeRows));
                hasActive = false;
            }
            const last = out[out.length - 1];
            if (!last || !_sameSegmentGeometry(last, seg.cols, segRows)) {
                out.push(_makeSegment(nextOffset, seg.cols, segRows));
            }
        }
    }
    if (out.length === 0 && hasActive) {
        out.push(_makeSegment(0, activeCols, activeRows));
    }
    return out;
}

// Append a `(cols, rows)` geometry transition onto an already-normalized
// segments array without sorting. Returns the original array reference
// unchanged when no transition occurred; coalesces consecutive zero-output
// resizes at `prevLen`; when `mutateInPlace` is true and a transition occurs,
// mutates in place so steady-state and live capture paths minimize allocations.
function _appendSegmentTransition(segments, prevLen, prevCols, prevRows, normCols, normRows, mutateInPlace) {
    if (normCols === null) return segments;
    const len = segments.length;
    if (len > 0) {
        const last = segments[len - 1];
        if (_sameSegmentGeometry(last, normCols, normRows)) return segments;
        const target = mutateInPlace
            ? segments
            : segments.map(s => _makeSegment(s.offset, s.cols, _segRows(s)));
        const targetLast = target[target.length - 1];
        if (targetLast.offset === prevLen) {
            if (target.length >= 2 && _sameSegmentGeometry(target[target.length - 2], normCols, normRows)) {
                target.pop();
            } else {
                target[target.length - 1] = _makeSegment(prevLen, normCols, normRows);
            }
        } else {
            target.push(_makeSegment(prevLen, normCols, normRows));
        }
        return _boundColSegments(target);
    }
    if (prevLen === 0) return [_makeSegment(0, normCols, normRows)];
    if (prevCols !== null) {
        return prevCols === normCols && prevRows === normRows
            ? [_makeSegment(0, prevCols, prevRows)]
            : [_makeSegment(0, prevCols, prevRows), _makeSegment(prevLen, normCols, normRows)];
    }
    // Legacy prefix has no recorded geometry; tag only the newly appended suffix
    // so replay resolves the untracked prefix at viewport dimensions rather than
    // stamping the suffix's dimensions onto it.
    return [_makeSegment(prevLen, normCols, normRows)];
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
    return _trimContentTail(base + chunk, maxTail).text;
}

// Internal capture-update core shared by `appendContentWithCols` (immutable
// segments) and `appendTabCapture` (zero-wrapper in-place tab update).
function _appendContentCore(base, rawSegments, prevCols, prevRows, chunk, liveCols, liveRows, maxTail, mutateInPlace) {
    const cleanBase = typeof base === 'string' ? base : '';
    const normPrevCols = normalizeReplayCols(prevCols);
    const normPrevRows = normalizeReplayRows(prevRows);
    const segments = _isNormalizedColSegments(rawSegments, cleanBase.length)
        ? rawSegments
        : normalizeColSegments(rawSegments, cleanBase.length);

    if (typeof chunk !== 'string' || !chunk) {
        return { buffer: cleanBase, segments, cols: normPrevCols, rows: normPrevRows };
    }

    const prevLen = cleanBase.length;
    const normCols = normalizeReplayCols(liveCols);
    const normRows = normalizeReplayRows(liveRows);
    const lastSeg = segments.length > 0 ? segments[segments.length - 1] : null;
    const nextCols = normCols !== null
        ? normCols
        : (normPrevCols !== null ? normPrevCols : (lastSeg ? lastSeg.cols : null));
    const lastSegRows = _segRows(lastSeg);
    const nextRows = normRows !== null
        ? normRows
        : (normPrevRows !== null ? normPrevRows : lastSegRows);

    const updatedSegments = _appendSegmentTransition(
        segments,
        prevLen,
        normPrevCols,
        normPrevRows,
        normCols,
        normRows,
        mutateInPlace && segments === rawSegments,
    );

    const { text: buffer, dropped } = _trimContentTail(cleanBase + chunk, maxTail);
    const finalSegments = dropped > 0
        ? _shiftColSegments(updatedSegments, dropped, buffer.length)
        : (buffer.length > 0 ? updatedSegments : []);

    return { buffer, segments: finalSegments, cols: nextCols, rows: nextRows };
}

// Append a raw output chunk while tracking column-width transitions in
// `segments`. When `liveCols` is null/undefined (unfitted or unwired tab),
// the chunk is still appended and head-trim shifts existing segments without
// stamping an unknown or unfitted width onto the stream. Reuses `state.segments`
// directly with zero clone/sort on steady-state same-width chunks.
function appendContentWithCols(state, chunk, liveCols, liveRows, maxTail = MAX_CONTENT_TAIL) {
    return _appendContentCore(
        state?.buffer,
        state?.segments,
        state?.cols,
        state?.rows,
        chunk,
        liveCols,
        liveRows,
        maxTail,
        false,
    );
}

// Apply `_appendContentCore` output to a tab's capture fields in place.
function _applyCaptureResult(tab, next) {
    tab._contentBuffer = next.buffer;
    if (next.segments.length > 0) tab._contentColSegments = next.segments;
    else delete tab._contentColSegments;
    if (next.cols !== null) tab._contentCols = next.cols;
    else delete tab._contentCols;
    if (next.rows !== null) tab._contentRows = next.rows;
    else delete tab._contentRows;
}

// Mark a tab whose restored history replay ran so the first subsequent
// captured live output chunk lazily records REPLAY_EPILOGUE (resetting SGR,
// charsets, scroll region, cursor visibility, and ending with CRLF), keeping
// multi-round restore offsets and terminal state aligned without growing idle
// restarts.
function markTabReplaySeparator(tab) {
    if (!tab || typeof tab !== 'object') return;
    if (typeof tab._contentBuffer === 'string' && tab._contentBuffer.length > 0) {
        tab._replaySeparatorPending = true;
    } else {
        delete tab._replaySeparatorPending;
    }
}

// Hot-path tab capture updater for `ipc.js`: delegates directly to the shared
// core without allocating a per-chunk state wrapper object or cloning/sorting
// segments on steady-state same-width output.
function appendTabCapture(tab, chunk, liveCols, liveRows, maxTail = MAX_CONTENT_TAIL) {
    if (!tab || typeof tab !== 'object') return;
    if (tab._replaySeparatorPending && typeof chunk === 'string' && chunk.length > 0) {
        delete tab._replaySeparatorPending;
        if (typeof tab._contentBuffer === 'string' && tab._contentBuffer.length > 0) {
            _applyCaptureResult(
                tab,
                _appendContentCore(
                    tab._contentBuffer,
                    tab._contentColSegments,
                    tab._contentCols,
                    tab._contentRows,
                    REPLAY_EPILOGUE,
                    null,
                    null,
                    maxTail,
                    true,
                ),
            );
        }
    }
    _applyCaptureResult(
        tab,
        _appendContentCore(
            tab._contentBuffer,
            tab._contentColSegments,
            tab._contentCols,
            tab._contentRows,
            chunk,
            liveCols,
            liveRows,
            maxTail,
            true,
        ),
    );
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
function _truncateAtLastAltBalanceWithOffsets(text, offsets) {
    const hasOffsets = Array.isArray(offsets) && offsets.length > 0;
    if (typeof text !== 'string' || !text) {
        return {
            text: typeof text === 'string' ? text : '',
            offsets: hasOffsets ? offsets.map(() => 0) : [],
        };
    }
    const ENTER = '\x1b[?1049h';
    const EXIT = '\x1b[?1049l';
    const mapped = hasOffsets ? new Array(offsets.length) : [];
    let offIdx = 0;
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
        if (hasOffsets) {
            while (offIdx < offsets.length && offsets[offIdx] <= pos) {
                const curOff = offsets[offIdx];
                mapped[offIdx++] = out.length + (curOff - segStart);
            }
        }
        if (useEnter) {
            // Entering the alt screen from the normal one: everything before
            // this token is normal-screen content and is the fallback cut
            // point if the pair never closes.
            if (balance === 0) lastZeroOut = out.length + (pos - segStart);
            balance += 1;
            if (hasOffsets) {
                while (offIdx < offsets.length && offsets[offIdx] < tokenEnd) {
                    mapped[offIdx++] = out.length + (tokenEnd - segStart);
                }
            }
        } else if (balance > 0) {
            balance -= 1;
            if (balance === 0) lastZeroOut = out.length + (tokenEnd - segStart);
            if (hasOffsets) {
                while (offIdx < offsets.length && offsets[offIdx] < tokenEnd) {
                    mapped[offIdx++] = out.length + (tokenEnd - segStart);
                }
            }
        } else {
            // Stray exit with no captured enter: drop the token, keep both
            // sides of the text around it.
            out += text.slice(segStart, pos);
            if (hasOffsets) {
                while (offIdx < offsets.length && offsets[offIdx] < tokenEnd) {
                    mapped[offIdx++] = out.length;
                }
            }
            segStart = tokenEnd;
        }
        i = tokenEnd;
    }
    if (hasOffsets) {
        while (offIdx < offsets.length) {
            const clamped = Math.min(Math.max(offsets[offIdx], segStart), text.length);
            mapped[offIdx++] = out.length + (clamped - segStart);
        }
    }
    out += text.slice(segStart);
    if (balance > 0 && lastZeroOut >= 0) {
        out = out.slice(0, lastZeroOut);
        if (hasOffsets) {
            for (let k = 0; k < mapped.length; k++) {
                if (mapped[k] > out.length) mapped[k] = out.length;
            }
        }
    }
    return { text: out, offsets: mapped };
}

function truncateAtLastAltBalance(text) {
    if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
    return _truncateAtLastAltBalanceWithOffsets(text, null).text;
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
// Reconstruct only text and rendering controls: SGR, cursor/edit/erase/scroll/tab
// operations, character sets, and cursor visibility / balanced alt screens.
// OSC (including titles, links, colors and clipboard), control strings, bells,
// queries, window operations and input modes are deliberately not restored.
// Scan the complete bounded tail, so chunk boundaries cannot hide a sequence;
// incomplete controls are dropped before the epilogue and next live output.
// Offset-tracking core for `displayOnlyReplay`. Scans the complete bounded tail
// atomically so segment boundaries can neither hide an escape sequence nor
// split a multi-byte control or surrogate pair across replay writes.
function _displayOnlyReplayWithOffsets(text, offsets) {
    const hasOffsets = Array.isArray(offsets) && offsets.length > 0;
    if (typeof text !== 'string' || !text) {
        return { text: '', offsets: hasOffsets ? offsets.map(() => 0) : [] };
    }
    const mapped = hasOffsets ? new Array(offsets.length) : [];
    let offIdx = 0;
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (hasOffsets) {
            while (offIdx < offsets.length && offsets[offIdx] <= i) {
                mapped[offIdx++] = out.length;
            }
        }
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
                    || /^[\d;]*[@ABCDEFGHIJKLMPSTXZ`abdefgrsu]$/.test(body)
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
        if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
            const low = text.charCodeAt(i + 1);
            if (low >= 0xDC00 && low <= 0xDFFF) {
                out += text.slice(i, i + 2);
                i += 2;
                continue;
            }
        }
        i++;
        if (code === 0x84) out += '\x1bD';
        else if (code === 0x85) out += '\x1bE';
        else if (code === 0x88) out += '\x1bH';
        else if (code === 0x8d) out += '\x1bM';
        else if ((code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) || (code >= 8 && code <= 15)) out += text[i - 1];
    }
    if (hasOffsets) {
        while (offIdx < offsets.length) {
            mapped[offIdx++] = out.length;
        }
    }
    return { text: out, offsets: mapped };
}

function displayOnlyReplay(text) {
    if (typeof text !== 'string' || !text) return '';
    return _displayOnlyReplayWithOffsets(text, null).text;
}

// Build the bytes written into the fresh terminal on restore. Empty content
// replays nothing (no lone epilogue polluting a clean shell banner).
function replayPayload(saved) {
    const tail = appendContentTail('', normalizeRestoredContent(saved));
    const text = truncateAtLastAltBalance(displayOnlyReplay(tail));
    return text ? text + REPLAY_EPILOGUE : '';
}

// Build a single- or multi-segment replay plan from restored content and
// optional column-width segments. Full-buffer security filtering and alt-screen
// balancing run before slicing so segment boundaries can never bypass checks or
// split an escape sequence. Legacy saves without segments delegate directly to
// `resolveReplayDimensions` as a single-segment plan.
function buildReplayPlan({ content, savedCols, savedRows, savedSegments, viewportCols, viewportRows } = {}) {
    const raw = normalizeRestoredContent(content);
    if (!raw) return { cols: null, rows: null, segments: [], needsViewportCols: false, needsViewportRows: false };

    const { text: tail, dropped } = _trimContentTail(raw, MAX_CONTENT_TAIL);
    if (!tail) return { cols: null, rows: null, segments: [], needsViewportCols: false, needsViewportRows: false };

    const rawSegments = normalizeColSegments(savedSegments, raw.length);
    const tailSegments = dropped > 0
        ? _shiftColSegments(rawSegments, dropped, tail.length)
        : rawSegments;

    const rawOffsets = tailSegments.length > 0 ? tailSegments.map(s => s.offset) : null;
    const filtered = _displayOnlyReplayWithOffsets(tail, rawOffsets);
    const balanced = _truncateAtLastAltBalanceWithOffsets(filtered.text, filtered.offsets);
    const text = balanced.text;
    if (!text) return { cols: null, rows: null, segments: [], needsViewportCols: false, needsViewportRows: false };

    const normSavedRows = normalizeReplayRows(savedRows);
    const normViewportRows = normalizeReplayRows(viewportRows);
    const fallbackRows = normSavedRows !== null ? normSavedRows : normViewportRows;
    const needsViewportRows = normSavedRows === null;

    if (tailSegments.length === 0) {
        const fullReplay = text + REPLAY_EPILOGUE;
        const resolved = resolveReplayDimensions({
            savedCols,
            savedRows,
            viewportCols,
            viewportRows,
        });
        return {
            cols: resolved.cols,
            rows: resolved.rows,
            segments: [{ text: fullReplay, cols: resolved.cols, rows: resolved.rows }],
            needsViewportCols: normalizeReplayCols(savedCols) === null,
            needsViewportRows,
        };
    }

    const mappedOffsets = balanced.offsets;
    const slices = [];
    const firstOffset = mappedOffsets[0];
    let hasUntrackedPrefix = false;
    let anySegmentMissingRows = false;
    if (firstOffset > 0) {
        const prefixText = text.slice(0, firstOffset);
        if (prefixText) {
            hasUntrackedPrefix = true;
            // Untracked legacy prefix: do not stamp the later suffix's savedCols
            // onto it; resolve via viewport width, falling back to the first
            // tracked segment's cols when viewportCols is unavailable.
            const normViewportCols = normalizeReplayCols(viewportCols);
            const prefixCols = normViewportCols !== null ? normViewportCols : tailSegments[0].cols;
            const firstSegRows = _segRows(tailSegments[0]);
            const prefixRows = normViewportRows !== null
                ? normViewportRows
                : (normSavedRows !== null ? normSavedRows : firstSegRows);
            slices.push({ text: prefixText, cols: prefixCols, rows: prefixRows });
        }
    }
    for (let i = 0; i < tailSegments.length; i++) {
        const start = mappedOffsets[i];
        const end = (i + 1 < mappedOffsets.length) ? mappedOffsets[i + 1] : text.length;
        if (end <= start) continue;
        const sliceText = text.slice(start, end);
        if (!sliceText) continue;
        const rawSegRows = _segRows(tailSegments[i]);
        if (rawSegRows === null) anySegmentMissingRows = true;
        const segRows = rawSegRows !== null ? rawSegRows : fallbackRows;
        slices.push({ text: sliceText, cols: tailSegments[i].cols, rows: segRows });
    }

    const merged = [];
    for (let i = 0; i < slices.length; i++) {
        const s = slices[i];
        const prev = merged[merged.length - 1];
        if (prev && prev.cols === s.cols && prev.rows === s.rows) {
            prev.text += s.text;
        } else {
            merged.push({ text: s.text, cols: s.cols, rows: s.rows });
        }
    }
    if (merged.length === 0) {
        return { cols: null, rows: null, segments: [], needsViewportCols: false, needsViewportRows: false };
    }

    merged[merged.length - 1].text += REPLAY_EPILOGUE;
    return {
        cols: merged[0].cols,
        rows: merged[0].rows,
        segments: merged,
        needsViewportCols: hasUntrackedPrefix,
        needsViewportRows: hasUntrackedPrefix || (anySegmentMissingRows && normSavedRows === null),
    };
}

// Clear all restart-restore capture fields on a tab owner.
function clearTabCapture(tab) {
    if (!tab || typeof tab !== 'object') return;
    tab._contentBuffer = '';
    delete tab._contentCols;
    delete tab._contentRows;
    delete tab._contentColSegments;
    delete tab._replaySeparatorPending;
}

// Hydrate restart-restore capture fields on a tab from a persisted lastTabs entry.
function restoreTabCapture(tab, savedEntry) {
    if (!tab || typeof tab !== 'object') return;
    delete tab._replaySeparatorPending;
    if (!savedEntry || !savedEntry.content) return;
    const content = normalizeRestoredContent(savedEntry.content);
    tab._contentBuffer = content;
    if (!content) {
        delete tab._contentCols;
        delete tab._contentRows;
        delete tab._contentColSegments;
        return;
    }
    const cols = normalizeReplayCols(savedEntry.contentCols);
    const rows = normalizeReplayRows(savedEntry.contentRows);
    const segments = normalizeColSegments(savedEntry.contentColSegments, content.length);
    let effectiveRows = rows;
    if (segments.length > 0) {
        let finalSegments = segments;
        if (rows !== null) {
            let updated = null;
            for (let i = 0; i < segments.length; i++) {
                const seg = segments[i];
                if (seg.rows === undefined) {
                    if (!updated) updated = segments.slice();
                    updated[i] = _makeSegment(seg.offset, seg.cols, rows);
                }
            }
            if (updated) finalSegments = normalizeColSegments(updated, content.length);
        }
        tab._contentColSegments = finalSegments;
        const lastSeg = finalSegments[finalSegments.length - 1];
        tab._contentCols = cols !== null ? cols : lastSeg.cols;
        if (effectiveRows === null && lastSeg.rows !== undefined) effectiveRows = lastSeg.rows;
    } else if (cols !== null) {
        tab._contentCols = cols;
        tab._contentColSegments = [_makeSegment(0, cols, rows)];
    } else {
        delete tab._contentCols;
        delete tab._contentColSegments;
    }
    if (effectiveRows !== null) tab._contentRows = effectiveRows;
    else delete tab._contentRows;
}

// Snapshot fallback capture geometry from a live fitted terminal before
// clear-on-connect teardown while preserving any existing geometry segments.
function captureTabFallbackDims(tab) {
    if (!tab || typeof tab !== 'object' || !tab._contentBuffer || !tab.term) return;
    if (tab.term._ztermReplayPending || tab.term._ztermNeedsPostReplayFit) return;
    const liveCols = normalizeReplayCols(tab.term.cols);
    const liveRows = normalizeReplayRows(tab.term.rows);
    const existingCols = normalizeReplayCols(tab._contentCols);
    const existingRows = normalizeReplayRows(tab._contentRows);
    const segments = normalizeColSegments(tab._contentColSegments, tab._contentBuffer.length);
    const effectiveCols = existingCols !== null ? existingCols : liveCols;
    const effectiveRows = existingRows !== null ? existingRows : liveRows;
    if (existingCols === null && liveCols !== null) tab._contentCols = liveCols;
    if (existingRows === null && liveRows !== null) tab._contentRows = liveRows;
    if (segments.length > 0) {
        tab._contentColSegments = segments;
    } else if (effectiveCols !== null) {
        tab._contentColSegments = [_makeSegment(0, effectiveCols, effectiveRows)];
    }
}

// Serialize a tab's capture state for `save-last-tabs`. Never reads unfitted
// replay dimensions; omits `contentColSegments` on single-geometry tabs to avoid
// bloating config.json while keeping backwards compatibility via `contentCols`/`contentRows`.
function serializeTabCapture(tab, { restoreEnabled } = {}) {
    const content = (!tab || tab.splitRoot || !restoreEnabled)
        ? ''
        : (typeof tab._contentBuffer === 'string' ? tab._contentBuffer : '');
    if (!content) return { content: '' };
    const liveTerm = tab.term && !tab.term._ztermReplayPending && !tab.term._ztermNeedsPostReplayFit
        ? tab.term
        : null;
    const segments = normalizeColSegments(tab._contentColSegments, content.length);
    const lastSeg = segments.length > 0 ? segments[segments.length - 1] : null;
    const storedCols = normalizeReplayCols(tab._contentCols);
    const liveCols = liveTerm ? normalizeReplayCols(liveTerm.cols) : null;
    const cols = storedCols !== null
        ? storedCols
        : (lastSeg ? lastSeg.cols : liveCols);
    const storedRows = normalizeReplayRows(tab._contentRows);
    const liveRows = liveTerm ? normalizeReplayRows(liveTerm.rows) : null;
    const lastSegRows = _segRows(lastSeg);
    const rows = storedRows !== null
        ? storedRows
        : (lastSegRows !== null ? lastSegRows : liveRows);
    const out = { content };
    if (cols !== null) out.contentCols = cols;
    if (rows !== null) out.contentRows = rows;
    const isSingleGeometry = segments.length === 1
        && segments[0].offset === 0
        && segments[0].cols === cols
        && (segments[0].rows === undefined || segments[0].rows === rows);
    if (segments.length > 1 || (segments.length === 1 && !isSingleGeometry)) {
        out.contentColSegments = segments;
    }
    return out;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        appendContentTail, appendContentWithCols, appendTabCapture, normalizeColSegments,
        normalizeRestoredContent, truncateAtLastAltBalance,
        displayOnlyReplay, replayPayload, buildReplayPlan,
        clearTabCapture, restoreTabCapture, captureTabFallbackDims, serializeTabCapture,
        markTabReplaySeparator,
        REPLAY_EPILOGUE, MAX_CONTENT_TAIL, MAX_CONTENT_COL_SEGMENTS,
        MIN_REPLAY_COLS, MAX_REPLAY_COLS, MIN_REPLAY_ROWS, MAX_REPLAY_ROWS, DEFAULT_REPLAY_COLS,
        normalizeReplayCols, normalizeReplayRows, inferReplayCols, resolveReplayDimensions,
    };
}
