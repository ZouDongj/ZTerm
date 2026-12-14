# ZTerm

A Windows terminal with SSH management, split panes, SFTP file transfer, and a dark Luminous Ink interface. Built with Tauri 2, WebView2, xterm.js, and vanilla HTML/CSS/JavaScript.

## Features

- Multi-tab local terminals with PowerShell, CMD, Git Bash, and WSL detection, plus smooth horizontal scrolling on overflowing tab strips.
- SSH profiles and groups, password or public-key authentication, reconnect actions with working-directory restoration, and Expect/Send login scripts.
- Horizontal and vertical split panes, resizing, maximizing, and drag reordering.
- SFTP browsing, upload/download, drag-and-drop, progress, and cancellation, with explicit guidance and guarded SSH reconnect when the remote SFTP subsystem is refused. Right-click actions include file downloads, renaming, and deletion, plus directory opening, renaming, and empty-directory removal. Follow CWD uses shell directory reports; availability depends on the remote shell integration.
- Terminal color schemes, grouped quick commands, keyword/regex highlights, and editable keyboard shortcuts.
- Smooth cursors and conservative TUI software-caret recognition.

## Tab rename integration

Tabs never follow OSC 0/1/2 window titles — a program cannot rename a tab implicitly. Tools that deliberately want to label the tab they run in (for example an AI agent on a remote host) can use the explicit opt-in channel:

```text
ESC ] 1337 ; ZTermTabName=<name> ST
```

Both terminators are accepted (`\a` BEL or `\e\\` ST). An empty value clears the tool-provided name and restores default naming:

```bash
printf '\e]1337;ZTermTabName=my-ai-task\a'   # set the tab label
printf '\e]1337;ZTermTabName=\a'             # clear it
```

The tool name is display-only: it is never written into the persisted tab name and does not survive a restart. A manual rename (double-click the tab) always wins while set; clearing the manual name falls back to the tool name. The name follows its terminal across split, unsplit, and drag-to-tab moves.

Splitting a manually renamed single tab demotes the rename onto its original pane: the tab then joins its pane names, and on that pane the manual name still outranks the tool name. Collapsing or extracting back to a single terminal restores the tab-level rename.

## Install and build

Published packages, when available, are listed on [GitHub Releases](https://github.com/ZouDongj/zterm/releases). Local verification does not establish that a matching package has been published. Windows requires WebView2; see the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for runtime and MSVC setup.

For development, install stable Rust, Windows MSVC build tools, WebView2, and Node.js 22 or later (also required by the E2E runner).

```powershell
git clone https://github.com/ZouDongj/zterm.git
cd zterm
npm ci
npm run dev
```

Run npm commands from the repository root. `npm run build` creates the configured NSIS installer under `src-tauri/target/release/bundle/nsis/`; `npm run build:release` builds the release executable without packaging. Commands are defined in [package.json](package.json), and bundle settings in [tauri.conf.json](src-tauri/tauri.conf.json).

## Verification

Run `npm test` for Rust and frontend unit tests. The default pre-commit gate is `npm run verify`: unit tests, release executable build, then native UI E2E. `npm run e2e` alone uses an existing release executable.

The [E2E runner](scripts/e2e-check.mjs) and the subsequent [WebGL context-recovery checks](scripts/e2e-webgl-context-recovery.mjs) require a Windows desktop session and working WebView2. `npm run e2e` runs them serially. They copy the tested executable into a fresh sandbox, isolate application data, execution grants and the browser profile, and drive runtime interaction through the debugging protocol. The validated native background runtime selects its sandbox grant file; normal launches retain the account Known Folder store and all authorization checks still apply. A unit-test pass does not establish native UI behavior.

Keep the configured test virtual desktop inactive before running E2E (desktop 2 by default). The runner verifies placement and keeps its test window non-activating, including during minimize and restore checks. Missing, stale, or conflicting isolation evidence stops the run; there is no foreground fallback, and the runner does not switch the user's desktop. The user may keep working normally while E2E runs, including locking the screen or letting the display turn off: non-interference is proven by the native host guard, the desktop-id continuity check and the owned-pid foreground/owner-chain checks; a missing foreground window (lock screen, UAC secure desktop, a window losing activation at the sampling instant) is treated as a valid sample, sampling races are skipped within the 1500ms freshness bound, and the observer holds a system-required (not display-required) execution state so idle sleep does not stop the run. A locked-screen run with the display off was validated on Windows 11 (S3 standby): both native E2E suites passed. Switching to another virtual desktop still stops the run safely. Normal application launches are unaffected.

Phases E and F of the WebGL context-recovery suite (vim/WebGL animation classification and native reduced-motion override) require Windows client-area animations to be enabled (in either a local console session or a Remote Desktop session with animations enabled). When the native Windows animation query confirms that client-area animations are disabled (`nativeAnimationsEnabled === false`), Phases E and F are each reported as an explicit `SKIPPED` line with the native state and instructions to enable Windows animation effects rather than failing the run, while the WebGL context-recovery phases (A–D) still run; if the native query itself is unavailable or falls back to `matchMedia`, the suite fails closed instead of skipping. Enable Windows animation effects (or Remote Desktop "Menu and window animations" in `mstsc`) and run `npm run e2e` to execute Phases E and F; a run with skipped groups does not establish animation coverage.

## Data and security

Configuration is stored as `config.json`. Debug builds default to `%APPDATA%\ZTerm`; release builds default to the current account's local app data, `%LOCALAPPDATA%\ZTerm`, so accounts on one machine never share a default configuration directory. A custom directory selected through settings is resolved through the `dataDir` pointer in `%APPDATA%\ZTerm\config.json`; if you deliberately point that pointer back at a legacy or shared location, the write behavior and access rights of that location are your choice's responsibility — the default never falls back there. A configuration left beside the executable by pre-isolation releases (`<install dir>\data\config.json`) is only a one-time seed source for the account-local copy: normal saves never write it, and the per-machine installer locks a legacy shared data directory to read and execute for Users — cutting both inherited and explicit write grants, with full control left to Administrators and SYSTEM. These rules are implemented by `resolve_data_dir` in [zterm.rs](src-tauri/src/zterm.rs).

The uninstaller's optional "delete app data" checkbox is unchecked by default. When checked during an interactive uninstall (never during an update, passive or silent uninstall), it removes the current account's `%APPDATA%\ZTerm` and `%LOCALAPPDATA%\ZTerm` trees together with the WebView2 bundle cache. It deliberately does not follow a custom `dataDir` pointer: remove a data directory outside those trees manually. A per-machine uninstall only affects the elevated account that runs it; other accounts and a legacy `<install dir>\data` directory are left untouched.

Saved SSH passwords use Windows DPAPI encryption. Other configuration, including login-script text, is not covered by that password-encryption claim. Host-key fingerprints are stored separately in `%APPDATA%\ZTerm\known_hosts.json`: the first key is trusted automatically, and a changed key requires confirmation. This trust-on-first-use policy does not independently verify a server's first connection.

Settings live per Windows account: each account gets its own seeded copy of any configuration left in a shared location by a pre-isolation release, and the installer removes write access from a legacy shared data directory so no account keeps writing shared state. Copying or sharing configuration does not grant another account permission to run its startup commands: the Rust backend requires a one-use authorization for each local launch and SSH destination/startup definition. Only code-defined standard shells in the account's default directory can start without a dialog: System32 Windows PowerShell or CMD with harmless startup flags, and ProgramFiles Git Bash at `Git\bin\bash.exe` (including the resolved x86 variant) with no arguments or only `-i`, `-l`, `--login`, `-il`, or `-li`. The exact `bin\bash.exe` registered by the machine-level Git for Windows installer can instead be approved once and remembered with those same argument and directory restrictions; it is not silently trusted merely because its install root is outside ProgramFiles. Every other local launch requires per-launch approval and cannot be remembered, even when its definition is unchanged. Cancellation that reaches the native gate before its final launch decision prevents startup; cancellation after a process has started cannot undo commands it already ran.

An account may remember an unchanged SSH destination/startup definition or an unchanged machine-registered Git Bash launch; display names, fonts and other appearance settings do not affect that grant. Legacy local grants from before this policy are ignored. SSH descriptors cover host, port, username, login scripts, `followCwd`, and credential provenance. Standard Git descriptors cover the executable path and image hash, arguments, and default directory; any change requires re-approval. The keyed fingerprints are sealed with CurrentUser DPAPI under the Windows Local App Data Known Folder (`ZTerm\execution-trust.v1.bin`), independently of the `dataDir` pointer. The file contains no plaintext launch definitions, decrypted SSH passwords, or private-key contents. Administrator launches and credentials using legacy plaintext-compatible encodings receive only one-time approval. The account-bound password-encryption behavior is unchanged: copying a configuration does not make one account's DPAPI password decryptable by another account.

Startup verification accepts ordinary local executable and directory paths, including extended-length local DOS paths. UNC/device paths, mapped remote volumes, and paths traversing junctions, symbolic links or cloud placeholders are conservatively refused before following them; select the real local path. Custom executable files must be at most 128 MiB; they are checked for changes and pinned through spawn. Remembered SSH grants also require a regular local account-storage path. Approval does not content-bind indirect local dependencies such as DLLs or interpreter configuration files. SSH credential provenance is bound, but referenced private-key file contents are not; their integrity is a credential-management concern outside the local execution-consent boundary. Remote hosts and other referenced resources are not authenticated by this check.

The Rust backend uses russh for SSH, russh-sftp for file transfer, portable-pty/ConPTY for local terminals, and arboard for the clipboard. Dependencies are declared in [Cargo.toml](src-tauri/Cargo.toml); resolved versions are in [Cargo.lock](src-tauri/Cargo.lock).

## License

MIT © 2026 zoudongjie. See [LICENSE](LICENSE). Bundled xterm.js and addon notices are in [src/vendor](src/vendor); bundled JetBrainsMonoNL Nerd Font Mono notices (SIL OFL 1.1) are in [src/assets/fonts](src/assets/fonts).
