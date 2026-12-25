// ZTerm - SSH connection snapshot, endpoint binding, and failure disposition.
//
// Pure orchestration rules with zero DOM or IPC dependencies; loaded in
// page order after ssh-attempts.js and exported for Node unit/integration tests.
const SshConnectOrchestrator = (() => {
    const CRED_DECRYPT_FAIL_MSG = '已保存的密码无法在此计算机上解密，请编辑该连接并重新输入密码';
    const RETRY_BACKOFF_MS = Object.freeze([2000, 5000, 10000]);
    const MAX_HANDSHAKE_RETRIES = 3;

    const HANDSHAKE_TRANSIENT_DETAIL_RE = /timeout|timed out|connection (aborted|closed|refused|reset)|key exchange|network|eof|os error 100(50|51|53|54|60|61)/i;
    const LEGACY_HANDSHAKE_TRANSIENT_RE = /timeout|timed out|connection (aborted|closed|refused|reset)|key exchange|network|eof|tcp\/handshake.*disconnected|os error 100(50|51|53|54|60|61)/i;

    function normalizePort(port) {
        if (port == null) return 22;
        if (typeof port === 'number') {
            return Number.isInteger(port) ? port : 0;
        }
        if (typeof port === 'string') {
            const trimmed = port.trim();
            if (trimmed === '') return 22;
            if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
            return 0;
        }
        return 0;
    }

    function isValidPort(port) {
        return Number.isInteger(port) && port >= 1 && port <= 65535;
    }

    function normalizeEndpoint(host, port, username) {
        return {
            host: String(host || '').trim().toLowerCase(),
            port: normalizePort(port),
            username: String(username || '').trim(),
        };
    }

    function endpointsMatch(a, b) {
        if (!a || !b) return false;
        const na = normalizeEndpoint(a.host, a.port, a.username ?? a.user);
        const nb = normalizeEndpoint(b.host, b.port, b.username ?? b.user);
        return na.host === nb.host && na.port === nb.port && na.username === nb.username;
    }

    function cloneLoginScripts(scripts) {
        if (!Array.isArray(scripts) || scripts.length === 0) return Object.freeze([]);
        return Object.freeze(scripts.map((s) => Object.freeze({
            expect: String(s?.expect ?? ''),
            send: String(s?.send ?? ''),
            isRegex: !!s?.isRegex,
            optional: !!s?.optional,
        })));
    }

    function isCredentialDecryptFailure(res, err) {
        const kind = res && (res.errorKind || res.kind);
        if (kind === 'credential-decrypt-failed') return true;
        const msg = String((res && res.error) || (err && err.message) || err || '');
        return /decrypt|解密/i.test(msg);
    }

    function createLaunchSnapshot(profile) {
        const p = profile && typeof profile === 'object' ? profile : {};
        const encryptedPassword = String(p.encryptedPassword || '');
        const privateKeyPath = String(p.privateKeyPath || '');
        const port = normalizePort(p.port);
        const needsRegistration = isValidPort(port) && !!(encryptedPassword || privateKeyPath);
        return Object.freeze({
            endpointChanged: false,
            profileId: p.id || null,
            name: String(p.name || '').trim(),
            host: String(p.host || '').trim(),
            port,
            username: String(p.username ?? p.user ?? '').trim(),
            followCwd: !!p.followCwd,
            loginScripts: cloneLoginScripts(p.loginScripts),
            encryptedPassword,
            privateKeyPath,
            needsRegistration,
            credentialMode: needsRegistration ? 'profile-register' : 'none',
            credentialId: null,
            profileFound: true,
        });
    }

    function attachRegisteredCredential(snapshot, credId) {
        const base = snapshot && typeof snapshot === 'object' ? snapshot : {};
        return Object.freeze({
            ...base,
            loginScripts: cloneLoginScripts(base.loginScripts),
            needsRegistration: false,
            credentialMode: 'pre-registered',
            credentialId: credId || null,
        });
    }

    function resolveConnectSnapshot(target, profiles) {
        const t = target && typeof target === 'object' ? target : {};
        const profileId = t.profileId || null;
        const host = String(t.host || '').trim();
        const port = normalizePort(t.port);
        const username = String(t.username ?? t.user ?? '').trim();
        const existingCredId = t.existingCredId || null;
        const list = Array.isArray(profiles) ? profiles : [];
        const prof = profileId ? (list.find((x) => x && x.id === profileId) || null) : null;

        if (prof) {
            const profHost = String(prof.host || '').trim();
            const profPort = normalizePort(prof.port);
            const profUser = String(prof.username ?? prof.user ?? '').trim();
            const ownerEp = normalizeEndpoint(host, port, username);
            const profEp = normalizeEndpoint(profHost, profPort, profUser);
            const endpointChanged = !endpointsMatch(ownerEp, profEp);
            const encryptedPassword = String(prof.encryptedPassword || '');
            const privateKeyPath = String(prof.privateKeyPath || '');
            const hasValidEndpoint = !!(profHost && profUser && isValidPort(profPort));
            const needsRegistration = hasValidEndpoint && !!(encryptedPassword || privateKeyPath);
            return Object.freeze({
                endpointChanged,
                profileId,
                host: profHost,
                port: profPort,
                username: profUser,
                followCwd: !!prof.followCwd,
                loginScripts: cloneLoginScripts(prof.loginScripts),
                encryptedPassword,
                privateKeyPath,
                needsRegistration,
                credentialMode: needsRegistration ? 'profile-register' : 'none',
                credentialId: null,
                profileFound: true,
            });
        }

        return Object.freeze({
            endpointChanged: false,
            profileId,
            host,
            port,
            username,
            followCwd: false,
            loginScripts: Object.freeze([]),
            encryptedPassword: '',
            privateKeyPath: '',
            needsRegistration: false,
            credentialMode: existingCredId ? 'reuse-handle' : 'none',
            credentialId: existingCredId,
            profileFound: false,
        });
    }

    function resolveOwnerEndpoint(tab, pane) {
        if (pane) {
            const hasOwnEndpoint = !!(pane._sshHost || pane._sshUser || pane._sshProfileId);
            return {
                host: hasOwnEndpoint ? pane._sshHost : (tab && tab.host),
                port: hasOwnEndpoint ? pane._sshPort : (tab && tab.port),
                username: hasOwnEndpoint ? pane._sshUser : (tab && tab.user),
                credentialId: hasOwnEndpoint ? pane._sshCredId : (pane._sshCredId || (tab && tab._credId)),
                profileId: hasOwnEndpoint ? pane._sshProfileId : (pane._sshProfileId || (tab && tab.sshProfileId)),
            };
        }
        return {
            host: tab && tab.host,
            port: tab && tab.port,
            username: tab && tab.user,
            credentialId: tab && tab._credId,
            profileId: tab && tab.sshProfileId,
        };
    }

    function resolveRestoreSnapshot(saved, profiles) {
        const item = saved && typeof saved === 'object' ? saved : {};
        const profileId = item.sshProfileId || null;
        const list = Array.isArray(profiles) ? profiles : [];
        const prof = profileId ? (list.find((x) => x && x.id === profileId) || null) : null;
        const savedHost = String(item.host ?? item._sshHost ?? '').trim();
        const savedUser = String(item.user ?? item.username ?? item._sshUser ?? '').trim();
        const rawPort = item.port ?? item._sshPort;
        const hasRawPort = rawPort != null && String(rawPort).trim() !== '';
        const useProfileEndpoint = !savedHost && !savedUser && !hasRawPort && !!prof;
        return resolveConnectSnapshot({
            host: useProfileEndpoint ? prof.host : savedHost,
            port: useProfileEndpoint ? prof.port : rawPort,
            username: useProfileEndpoint ? (prof.username ?? prof.user) : savedUser,
            profileId,
            existingCredId: null,
        }, list);
    }

    function isRetryableHandshakeError(error, retryable) {
        if (retryable === false) return false;
        const msg = String(error || '').replace(/^Error:\s*/i, '').trim();
        if (!msg || /^SSH host key verification\b/i.test(msg)) return false;
        const m = /^SSH connect \(tcp\/handshake [^)]*\):\s*(.*)$/i.exec(msg);
        if (m) {
            const detail = m[1] || '';
            if (/\bUnknown server key\b/i.test(detail)) return false;
            if (/\bdisconnected\b/i.test(detail)) return true;
            return HANDSHAKE_TRANSIENT_DETAIL_RE.test(detail);
        }
        if (/\bUnknown server key\b/i.test(msg)) return false;
        return LEGACY_HANDSHAKE_TRANSIENT_RE.test(msg);
    }

    function classifyFailureDisposition({
        error,
        retryable,
        retryCount = 0,
        maxRetries = MAX_HANDSHAKE_RETRIES,
    } = {}) {
        const count = Number.isInteger(retryCount) && retryCount >= 0 ? retryCount : 0;
        if (isRetryableHandshakeError(error, retryable) && count < maxRetries) {
            return {
                action: 'retry',
                nextRetryCount: count + 1,
                backoffMs: RETRY_BACKOFF_MS[Math.min(count, RETRY_BACKOFF_MS.length - 1)],
            };
        }
        return { action: 'fail' };
    }

    function canUpgradeProfileAuth(ownerEndpoint, profile) {
        if (!ownerEndpoint || !profile) return false;
        if (!String(ownerEndpoint.host || '').trim() || !String(profile.host || '').trim()) return false;
        return endpointsMatch(ownerEndpoint, profile);
    }

    return {
        CRED_DECRYPT_FAIL_MSG,
        RETRY_BACKOFF_MS,
        MAX_HANDSHAKE_RETRIES,
        normalizePort,
        normalizeEndpoint,
        endpointsMatch,
        cloneLoginScripts,
        isCredentialDecryptFailure,
        createLaunchSnapshot,
        attachRegisteredCredential,
        resolveConnectSnapshot,
        resolveRestoreSnapshot,
        resolveOwnerEndpoint,
        isRetryableHandshakeError,
        classifyFailureDisposition,
        canUpgradeProfileAuth,
    };
})();

if (typeof globalThis !== 'undefined') {
    globalThis.SshConnectOrchestrator = SshConnectOrchestrator;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SshConnectOrchestrator };
}
