import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_CORE = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const SEMVER_PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_BUILD_ID = '[0-9A-Za-z-]+';
const SEMVER_RE = new RegExp(
    `^${SEMVER_CORE}(?:-${SEMVER_PRE_ID}(?:\\.${SEMVER_PRE_ID})*)?(?:\\+${SEMVER_BUILD_ID}(?:\\.${SEMVER_BUILD_ID})*)?$`,
);

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(raw) {
    return String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * Extract the `version` field from `[package]` in Cargo.toml without matching
 * dependency versions elsewhere in the manifest.
 */
export function extractCargoPackageVersion(tomlSource) {
    let inPackageSection = false;
    for (const rawLine of normalizeText(tomlSource).split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const sectionMatch = /^\[([^\]]+)\](?:\s*#.*)?$/.exec(line);
        if (sectionMatch) {
            inPackageSection = sectionMatch[1].trim() === 'package';
            continue;
        }
        if (inPackageSection) {
            const verMatch = /^version\s*=\s*"([^"]+)"\s*(?:#.*)?$/.exec(line);
            if (verMatch) return verMatch[1];
        }
    }
    throw new Error('Could not find [package].version in Cargo.toml');
}

/**
 * Extract the `version` field for the local workspace package block in Cargo.lock.
 */
export function extractCargoLockPackageVersion(lockSource, packageName = 'zterm') {
    const blocks = normalizeText(lockSource).split(/\n(?=\[\[package\]\])/);
    const nameRe = new RegExp(`^name\\s*=\\s*"${escapeRegExp(packageName)}"\\s*$`, 'm');
    const verRe = /^version\s*=\s*"([^"]+)"\s*$/m;
    const sourceRe = /^source\s*=/m;
    for (const block of blocks) {
        if (!block.trimStart().startsWith('[[package]]')) continue;
        if (!nameRe.test(block) || sourceRe.test(block)) continue;
        const match = verRe.exec(block);
        if (match) return match[1];
    }
    throw new Error(`Could not find workspace [[package]] version for "${packageName}" in Cargo.lock`);
}

/**
 * Collect and validate all 6 release version fields across the 5 repository manifests.
 */
export function collectManifestVersions(files) {
    const pkg = JSON.parse(normalizeText(files.packageJson));
    const pkgLock = JSON.parse(normalizeText(files.packageLockJson));
    const tauriConf = JSON.parse(normalizeText(files.tauriConfJson));

    return {
        'package.json:version': pkg.version,
        'package-lock.json:version': pkgLock.version,
        'package-lock.json:packages[""].version': pkgLock.packages && pkgLock.packages[''] ? pkgLock.packages[''].version : undefined,
        'src-tauri/tauri.conf.json:version': tauriConf.version,
        'src-tauri/Cargo.toml:[package].version': extractCargoPackageVersion(files.cargoToml),
        'src-tauri/Cargo.lock:zterm.version': extractCargoLockPackageVersion(files.cargoLock, 'zterm'),
    };
}

/**
 * Assert every manifest version field is valid SemVer, identical, and optionally
 * matches a git release tag (`v<version>`).
 */
export function assertVersionsConsistent(versions, expectedTag = '') {
    const entries = Object.entries(versions);
    assert.ok(entries.length === 6, `Expected 6 version fields, got ${entries.length}`);

    for (const [label, value] of entries) {
        assert.equal(typeof value, 'string', `${label} must be a string`);
        assert.match(value, SEMVER_RE, `${label} ("${value}") is not valid SemVer`);
    }

    const expected = entries[0][1];
    for (const [label, value] of entries) {
        assert.equal(value, expected, `Version drift: ${label}="${value}" != package.json="${expected}"`);
    }

    const trimmedTag = String(expectedTag || '').trim();
    if (trimmedTag) {
        assert.equal(
            trimmedTag,
            `v${expected}`,
            `Release tag "${trimmedTag}" does not match manifest version "v${expected}"`,
        );
    }
    return expected;
}

function readRepoManifestFiles(rootDir = ROOT_DIR) {
    return {
        packageJson: readFileSync(resolve(rootDir, 'package.json'), 'utf8'),
        packageLockJson: readFileSync(resolve(rootDir, 'package-lock.json'), 'utf8'),
        tauriConfJson: readFileSync(resolve(rootDir, 'src-tauri/tauri.conf.json'), 'utf8'),
        cargoToml: readFileSync(resolve(rootDir, 'src-tauri/Cargo.toml'), 'utf8'),
        cargoLock: readFileSync(resolve(rootDir, 'src-tauri/Cargo.lock'), 'utf8'),
    };
}

test('all 5 release manifests (6 fields) declare an identical valid SemVer version', () => {
    const versions = collectManifestVersions(readRepoManifestFiles());
    const expectedTag = process.env.ZTERM_EXPECTED_TAG || '';
    const resolved = assertVersionsConsistent(versions, expectedTag);
    assert.ok(resolved.length > 0);
});

test('version parsers ignore dependencies, inline section comments, BOM/CRLF, and registry crates', () => {
    const cargoToml = [
        '\uFEFF[package] # main package',
        'name = "zterm"',
        '# version = "9.9.9"',
        'version = "1.2.6-dev.4" # current',
        '',
        '[dependencies] # inline comment must leave [package]',
        'serde = { version = "1.0.0" }',
        'version = "0.0.1"',
    ].join('\r\n');
    assert.equal(extractCargoPackageVersion(cargoToml), '1.2.6-dev.4');

    const cargoLock = [
        '\uFEFFversion = 4',
        '',
        '[[package]]',
        'name = "zterm"',
        'version = "9.9.9"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
        '',
        '[[package]]',
        'name = "zterm"',
        'version = "1.2.6-dev.4"',
        '',
        '[[package]]',
        'name = "zterm-helper"',
        'version = "2.0.0"',
    ].join('\r\n');
    assert.equal(extractCargoLockPackageVersion(cargoLock, 'zterm'), '1.2.6-dev.4');
});

test('assertVersionsConsistent rejects manifest drift, invalid SemVer, and tag mismatch', () => {
    const base = {
        packageJson: JSON.stringify({ version: '1.2.6' }),
        packageLockJson: JSON.stringify({ version: '1.2.6', packages: { '': { version: '1.2.6' } } }),
        tauriConfJson: JSON.stringify({ version: '1.2.6' }),
        cargoToml: '[package]\nname = "zterm"\nversion = "1.2.6"\n',
        cargoLock: '[[package]]\nname = "zterm"\nversion = "1.2.6"\n',
    };
    assert.equal(assertVersionsConsistent(collectManifestVersions(base), 'v1.2.6'), '1.2.6');

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions({
            ...base,
            packageLockJson: JSON.stringify({ version: '1.2.5', packages: { '': { version: '1.2.6' } } }),
        })),
        /Version drift: package-lock\.json:version/,
    );

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions({
            ...base,
            packageLockJson: JSON.stringify({ version: '1.2.6', packages: { '': { version: '1.2.5' } } }),
        })),
        /Version drift: package-lock\.json:packages\[""\]\.version/,
    );

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions({
            ...base,
            tauriConfJson: JSON.stringify({ version: '1.2.5' }),
        })),
        /Version drift: src-tauri\/tauri\.conf\.json:version/,
    );

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions({
            ...base,
            cargoToml: '[package]\nname = "zterm"\nversion = "1.2.5"\n',
        })),
        /Version drift: src-tauri\/Cargo\.toml:\[package\]\.version/,
    );

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions({
            ...base,
            cargoLock: '[[package]]\nname = "zterm"\nversion = "1.2.6-dev.4"\n',
        })),
        /Version drift: src-tauri\/Cargo\.lock:zterm\.version/,
    );

    for (const badVer of ['01.2.6', '1.2.6-dev..4', '1.2.6-dev.04', '1.2.6+.']) {
        assert.throws(
            () => assertVersionsConsistent(collectManifestVersions({
                packageJson: JSON.stringify({ version: badVer }),
                packageLockJson: JSON.stringify({ version: badVer, packages: { '': { version: badVer } } }),
                tauriConfJson: JSON.stringify({ version: badVer }),
                cargoToml: `[package]\nname = "zterm"\nversion = "${badVer}"\n`,
                cargoLock: `[[package]]\nname = "zterm"\nversion = "${badVer}"\n`,
            })),
            /is not valid SemVer/,
        );
    }

    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions(base), 'v1.2.6-dev.4'),
        /Release tag "v1\.2\.6-dev\.4" does not match manifest version "v1\.2\.6"/,
    );

    const prerelease = {
        packageJson: JSON.stringify({ version: '1.2.6-dev.4' }),
        packageLockJson: JSON.stringify({ version: '1.2.6-dev.4', packages: { '': { version: '1.2.6-dev.4' } } }),
        tauriConfJson: JSON.stringify({ version: '1.2.6-dev.4' }),
        cargoToml: '[package]\nname = "zterm"\nversion = "1.2.6-dev.4"\n',
        cargoLock: '[[package]]\nname = "zterm"\nversion = "1.2.6-dev.4"\n',
    };
    assert.throws(
        () => assertVersionsConsistent(collectManifestVersions(prerelease), 'v1.2.6-DEV.4'),
        /Release tag "v1\.2\.6-DEV\.4" does not match manifest version "v1\.2\.6-dev\.4"/,
    );
});
