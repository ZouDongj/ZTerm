// ZTerm - remote POSIX path normalization for SFTP upload-conflict checks

// Canonicalize an absolute remote path for upload-conflict comparisons:
// collapse duplicate slashes, drop '.' segments, resolve '..' lexically
// (never above the root) and strip the trailing slash ('/' itself stays '/').
// This is a conservative conflict heuristic, never a mutation path: remote
// symlinks can make lexically equal strings resolve to different directories.
// Case is preserved — remote filesystems may be case-sensitive. Non-absolute
// or non-string input is returned unchanged so exotic pass-through values
// keep their existing comparison semantics.
function normalizeRemotePath(p) {
    if (typeof p !== 'string' || p === '' || p[0] !== '/') return p;
    const segs = [];
    for (const seg of p.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') { if (segs.length) segs.pop(); continue; }
        segs.push(seg);
    }
    return segs.length ? '/' + segs.join('/') : '/';
}

if (typeof module !== 'undefined' && module.exports) module.exports = { normalizeRemotePath };
