// ZTerm - SSH profile display model (pure, no DOM; browser global + CommonJS dual export)
//
// Single source for how an SSH connection is presented, shared by the
// settings manager page, the standalone manager overlay and the session
// selector. Render layers escape text for their own context; these functions
// only compute raw display values. They never mutate the source profile and
// never return credential material.
(function installSshDisplay(root) {
    'use strict';

    // Effective port semantics used across the whole app: port || 22.
    // Number() also normalizes string ports from hand-edited config files
    // (and drops garbage like "22;rm -rf" to the 22 default via NaN).
    function effectivePort(profile) {
        return Number(profile && profile.port) || 22;
    }

    // Bracket-wrap IPv6 literals for host:port display. Already-bracketed
    // values pass through untouched; the raw host is never rewritten.
    function formatEndpoint(host, port) {
        const h = String(host || '');
        const wrapped = h.indexOf(':') !== -1 && h.charAt(0) !== '[' ? '[' + h + ']' : h;
        return wrapped + ':' + port;
    }

    // Display model for one SSH profile.
    //   unnamed (no name, or name identical to host):
    //       primary = host (technical/mono text), meta = "user · 端口 port"
    //   named (any other explicit name):
    //       primary = full stored name (UI text), meta = "host:port · user"
    function sshDisplayModel(profile) {
        const p = profile || {};
        const name = String(p.name || '').trim();
        const host = String(p.host || '');
        const user = String(p.username || '');
        const port = effectivePort(p);
        // An explicit name that merely repeats the host counts as unnamed:
        // the connection is introduced by its technical address instead.
        const named = name.length > 0 && name !== host;
        return {
            primary: named ? name : host,
            primaryIsHost: !named,
            endpoint: formatEndpoint(host, port),
            user: user,
            port: port,
            named: named,
            keyAuth: p.authType === 'key' || !!p.privateKeyPath,
        };
    }

    // Search match across name, host, username, effective port and group
    // (case-insensitive, substring). Empty query matches everything.
    function sshProfileMatches(profile, query) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return true;
        const p = profile || {};
        const haystack = [p.name, p.host, p.username, String(effectivePort(p)), p.group];
        return haystack.some(v => String(v || '').toLowerCase().indexOf(q) !== -1);
    }

    // Single-source-of-truth match counter reusing sshProfileMatches.
    function countMatchingSshProfiles(profiles, query) {
        if (!Array.isArray(profiles) || profiles.length === 0) return 0;
        let count = 0;
        for (let i = 0; i < profiles.length; i++) {
            if (sshProfileMatches(profiles[i], query)) count++;
        }
        return count;
    }

    // Parse a decimal TCP port string in 1..=65535; returns canonical digits or ''.
    function _parseValidPort(raw) {
        if (!/^\d+$/.test(raw)) return '';
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 1 || num > 65535) return '';
        return String(num);
    }

    // Parse a non-matching SSH search query into prefill fields for quick-add:
    // supports plain IPv4/hostname/IPv6, [user@]host[:port], and
    // [user@][ipv6][:port]. Returns null when the input is empty or malformed
    // (internal whitespace, dangling '@', or malformed bracketed host/port).
    function parseSshSearchPrefill(rawQuery) {
        const trimmed = String(rawQuery == null ? '' : rawQuery).trim();
        if (!trimmed) return null;

        let user = '';
        let target = trimmed;
        const atIdx = trimmed.lastIndexOf('@');
        if (atIdx !== -1) {
            const maybeUser = trimmed.slice(0, atIdx);
            const maybeTarget = trimmed.slice(atIdx + 1).trim();
            if (!maybeUser || /\s/.test(maybeUser) || !maybeTarget) return null;
            user = maybeUser;
            target = maybeTarget;
        }

        let host = target;
        let port = '';

        if (target.charAt(0) === '[') {
            const closeIdx = target.indexOf(']');
            if (closeIdx === -1) return null;
            const inner = target.slice(1, closeIdx).trim();
            if (!inner || /\s/.test(inner)) return null;
            const rest = target.slice(closeIdx + 1);
            if (rest === '') {
                host = inner;
            } else if (rest.charAt(0) === ':') {
                const parsedPort = _parseValidPort(rest.slice(1));
                if (!parsedPort) return null;
                host = inner;
                port = parsedPort;
            } else {
                return null;
            }
        } else {
            const firstColon = target.indexOf(':');
            if (firstColon > 0 && firstColon === target.lastIndexOf(':')) {
                const maybeHost = target.slice(0, firstColon);
                const parsedPort = _parseValidPort(target.slice(firstColon + 1));
                if (maybeHost && !/\s/.test(maybeHost) && parsedPort) {
                    host = maybeHost;
                    port = parsedPort;
                }
            }
        }

        host = host.trim();
        if (!host || /\s/.test(host)) return null;
        return { host, user, port };
    }

    const api = {
        effectivePort,
        formatEndpoint,
        sshDisplayModel,
        sshProfileMatches,
        countMatchingSshProfiles,
        parseSshSearchPrefill,
    };
    root.SshDisplay = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
