// Fail-closed skip classifier and report formatting for animation-dependent
// phases (Phases E and F) of scripts/e2e-webgl-context-recovery.mjs.
//
// Only an authoritative native snapshot from ZTermReducedMotion
// (source === 'native', backed by Win32 SPI_GETCLIENTAREAANIMATION and
// SM_REMOTESESSION) with nativeAnimationsEnabled === false may authorize
// skipping Phases E and F. This matches src/renderer/reduced-motion.js, which
// gates smooth animations strictly on !nativeAnimationsEnabled rather than on
// remoteSession. Any missing, malformed, inconsistent, or fallback snapshot
// (such as 'page-match-media' or 'default') fails closed and returns
// { skip: false, reason: null } so a broken native IPC gate fails loudly
// instead of being masked as SKIPPED.
export function classifyAnimationPhaseSkip(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { skip: false, reason: null };
  }
  if (snapshot.source !== 'native') {
    return { skip: false, reason: null };
  }
  const { nativeAnimationsEnabled, remoteSession, reducedMotion } = snapshot;
  if (typeof nativeAnimationsEnabled !== 'boolean' || typeof remoteSession !== 'boolean') {
    return { skip: false, reason: null };
  }
  // When ZTermReducedMotion reports source === 'native', reducedMotion is
  // strictly !nativeAnimationsEnabled. Fail closed if a snapshot contradicts
  // that invariant instead of trusting corrupted state.
  if (reducedMotion !== undefined && reducedMotion !== !nativeAnimationsEnabled) {
    return { skip: false, reason: null };
  }
  if (nativeAnimationsEnabled === true) {
    return { skip: false, reason: null };
  }

  const condition = remoteSession
    ? 'remote desktop session with Windows client-area animations disabled'
    : 'Windows client-area animations disabled';
  const guidance = remoteSession
    ? 'enable Windows Settings → Accessibility → Visual effects → Animation effects (or mstsc Experience tab "Menu and window animations")'
    : 'enable Windows Settings → Accessibility → Visual effects → Animation effects';

  const reason = `${condition} (nativeAnimationsEnabled=${nativeAnimationsEnabled}, remoteSession=${remoteSession}); ${guidance}`;
  return { skip: true, reason };
}

export function formatSkipLine(name, reason) {
  return `↷ ${name} — SKIPPED: ${reason}`;
}

export function formatSummaryLine(passedCount, totalCount, skippedGroups = 0) {
  return `${passedCount}/${totalCount} 项通过${skippedGroups > 0 ? `，${skippedGroups} 组跳过` : ''}`;
}
