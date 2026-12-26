import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Recursively collect every regular file under `subDir` matching `extension`,
 * normalized to forward-slash repository-relative paths in sorted order.
 */
export function listRepoFiles(repoRoot, subDir, extension) {
    const baseDir = join(repoRoot, subDir);
    const out = [];
    for (const rawEntry of readdirSync(baseDir, { recursive: true })) {
        const entry = String(rawEntry).replace(/\\/g, '/');
        if (!entry.endsWith(extension)) continue;
        if (!statSync(join(baseDir, entry)).isFile()) continue;
        out.push(`${subDir}/${entry}`);
    }
    return out.sort();
}

/**
 * Read and concatenate every `.rs` source file under `src-tauri/src` in a
 * deterministic order, so frontend contract tests track string literals across
 * refactored Rust modules instead of coupling exclusively to `zterm.rs`.
 */
export function readCombinedRustSources(repoRoot) {
    return listRepoFiles(repoRoot, 'src-tauri/src', '.rs')
        .map((relPath) => readFileSync(join(repoRoot, relPath), 'utf8'))
        .join('\n');
}
