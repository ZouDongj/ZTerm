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

The [E2E runner](scripts/e2e-check.mjs) and the subsequent [WebGL context-recovery checks](scripts/e2e-webgl-context-recovery.mjs) require a Windows desktop session and working WebView2. `npm run e2e` runs them serially. They copy the tested executable into a fresh sandbox, isolate application data and the browser profile, and drive runtime interaction through the debugging protocol. A unit-test pass does not establish native UI behavior.

Each E2E run compiles [scripts/e2e-hidden-desktop.cs](scripts/e2e-hidden-desktop.cs) on demand with the Windows .NET Framework 4 `csc.exe`, creates a per-run Win32 hidden desktop (`ZTermE2E_<token>` via `CreateDesktopW`), and launches the tested executable there with taskbar skipping enabled. The runner never calls `SwitchDesktop` and does not rely on a separate Windows virtual desktop, so you can keep working and switching desktops normally while E2E runs. Inside the host, [src-tauri/src/background_e2e.rs](src-tauri/src/background_e2e.rs) verifies its thread desktop name (`GetThreadDesktop` / `UOI_NAME`, rejecting `Default`, `Winlogon`, and `Disconnect`) and publishes fresh status proofs checked against a 1500ms freshness bound; missing, stale, or conflicting isolation proof stops the run fail-closed with no foreground fallback. The launcher attaches the test process tree to a `KILL_ON_JOB_CLOSE` Job Object, closes the hidden desktop handle on exit, and holds a system-required (not display-required) execution state so idle sleep does not interrupt the run. Normal application launches are unaffected.

Phases E and F of the WebGL context-recovery suite (vim/WebGL animation classification and native reduced-motion override) require Windows client-area animations to be enabled (in either a local console session or a Remote Desktop session with animations enabled). When the native Windows animation query confirms that client-area animations are disabled (`nativeAnimationsEnabled === false`), Phases E and F are each reported as an explicit `SKIPPED` line with the native state and instructions to enable Windows animation effects rather than failing the run, while the WebGL context-recovery phases (A–D) still run; if the native query itself is unavailable or falls back to `matchMedia`, the suite fails closed instead of skipping. Enable Windows animation effects (or Remote Desktop "Menu and window animations" in `mstsc`) and run `npm run e2e` to execute Phases E and F; a run with skipped groups does not establish animation coverage.

## Data and security

Configuration is stored as `config.json`. Debug builds default to `%APPDATA%\ZTerm`; release builds default to the current account's local app data, `%LOCALAPPDATA%\ZTerm`, so accounts on one machine never share a default configuration directory. A custom directory selected through settings is resolved through the `dataDir` pointer in `%APPDATA%\ZTerm\config.json` (the default never falls back to a shared path): if you explicitly point `dataDir` to a directory writable by other Windows accounts or users, anyone who can modify that directory can change your startup commands, login scripts, and SSH targets — securing a custom `dataDir` is your responsibility. A configuration left beside the executable by pre-isolation releases (`<install dir>\data\config.json`) is only a one-time seed source for the account-local copy: normal saves never write it, and when a seed file comes from outside the current account's directories, ZTerm imports only portable visual appearance, keyboard shortcuts, highlight rules (with regex rules disabled by default), safe terminal display/clipboard preferences, and SSH connection bookmarks (name, host, port, username, group, and note) — saved passwords, private key paths, login scripts, quick commands, custom shell/profile commands, session tabs, and `dataDir`/proxy overrides are not carried over. Account-local seed sources (including `%APPDATA%\ZTerm\config.json` when used as a fallback mirror) are copied verbatim. The per-machine installer locks a legacy shared `<install dir>\data` directory to read and execute for Users and `OWNER RIGHTS` — cutting both inherited and explicit write grants, with full control left to Administrators and SYSTEM, without following reparse points. These rules are implemented by `AccountDirs::resolve_data_dir` in [account_dirs.rs](src-tauri/src/account_dirs.rs) and `seed_account_config_inner` in [config_store.rs](src-tauri/src/config_store.rs) together with [config_seed.rs](src-tauri/src/config_seed.rs).

The uninstaller's optional "delete app data" checkbox is unchecked by default. When checked during an interactive uninstall (never during an update, passive or silent uninstall), it removes the current account's `%APPDATA%\ZTerm` and `%LOCALAPPDATA%\ZTerm` trees together with the WebView2 bundle cache. It deliberately does not follow a custom `dataDir` pointer: remove a data directory outside those trees manually. A per-machine uninstall only affects the elevated account that runs it; other accounts and a legacy `<install dir>\data` directory are left untouched.

Saved SSH passwords use CurrentUser Windows DPAPI encryption (other configuration fields such as login-script text are not covered by that claim). Host-key fingerprints are stored separately in `%APPDATA%\ZTerm\known_hosts.json`: the first key is trusted automatically, and a changed key requires confirmation. This trust-on-first-use policy does not independently verify a server's first connection.

Consistent with Windows Terminal, local shells and SSH connections (saved or ad hoc) launch directly — across standard and administrator runs, default and custom data directories, MSIX app execution aliases, junctions/symlinks, and custom commands or working directories — without per-launch confirmation dialogs or disk grant files (`execution-trust.v1.bin` is no longer created or used). The Rust backend binds each launch to a one-use cancellable ticket so closing a tab mid-launch prevents orphaned processes, fixes `powershell`/`cmd` to System32, searches bare executable short names in `PATH` rather than the working directory, and fails explicitly when a configured executable or startup directory does not exist instead of silently falling back to `%USERPROFILE%`.

The Rust backend uses russh for SSH, russh-sftp for file transfer, portable-pty/ConPTY for local terminals, and arboard for the clipboard. Dependencies are declared in [Cargo.toml](src-tauri/Cargo.toml); resolved versions are in [Cargo.lock](src-tauri/Cargo.lock).

## License

MIT © 2026 zoudongjie. See [LICENSE](LICENSE). Bundled xterm.js and addon notices are in [src/vendor](src/vendor); bundled JetBrainsMonoNL Nerd Font Mono notices (SIL OFL 1.1) are in [src/assets/fonts](src/assets/fonts).
