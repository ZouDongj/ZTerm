// Static contract tests for the vendored NSIS template and language files:
// - UPD-01: directory-scoped CreateFileW target lock guard, zero KillProcess /
//   CheckIfAppIsRunning, placed before NSIS_HOOK_PREINSTALL and in Uninstall
// - UPD-02: dual-install MultiUser fallback in .onInit and un.onInit
// - LangString key parity and required placeholder references
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER_NSI = readFileSync(resolve(ROOT, 'src-tauri/nsis/installer.nsi'), 'utf8');
const INSTALLER_NSH = readFileSync(resolve(ROOT, 'src-tauri/installer.nsh'), 'utf8');
const ZH_NSH = readFileSync(resolve(ROOT, 'src-tauri/installer-languages/SimpChinese.nsh'), 'utf8');
const EN_NSH = readFileSync(resolve(ROOT, 'src-tauri/installer-languages/English.nsh'), 'utf8');

function stripComments(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(';'))
    .map((line) => {
      // Strip trailing NSIS comments (outside quotes)
      let inDouble = false;
      let inSingle = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === ';' && !inDouble && !inSingle) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing block start: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing block end: ${endMarker}`);
  return source.slice(start, end + endMarker.length);
}

function parseLangStrings(text, langId) {
  const entries = new Map();
  const re = new RegExp(`^LangString\\s+(\\S+)\\s+\\$\\{${langId}\\}\\s+"(.*)"\\s*$`, 'gm');
  for (const match of text.matchAll(re)) {
    assert.equal(entries.has(match[1]), false, `duplicate LangString key ${match[1]} in ${langId}`);
    entries.set(match[1], match[2]);
  }
  return entries;
}

test('NSIS scripts never invoke CheckIfAppIsRunning, KillProcess, or FindProcess', () => {
  for (const [name, raw] of [
    ['installer.nsi', INSTALLER_NSI],
    ['installer.nsh', INSTALLER_NSH],
  ]) {
    const code = stripComments(raw);
    for (const forbidden of [
      'CheckIfAppIsRunning',
      'KillProcessCurrentUser',
      'KillProcess',
      'FindProcessCurrentUser',
      'FindProcess',
    ]) {
      assert.equal(
        code.includes(forbidden),
        false,
        `${name} active NSIS code must not reference ${forbidden}`,
      );
    }
  }
});

test('installer.nsi defines DRY UPD-01 target guard macro for both installer and uninstaller', () => {
  const macroBlock = extractBlock(
    INSTALLER_NSI,
    '!macro DEFINE_ZTERM_TARGET_GUARD UNPREFIX',
    '!macroend',
  );
  assert.match(INSTALLER_NSI, /!insertmacro DEFINE_ZTERM_TARGET_GUARD ""/);
  assert.match(INSTALLER_NSI, /!insertmacro DEFINE_ZTERM_TARGET_GUARD "un\."/);

  // CreateFileW probe with GENERIC_WRITE (0x40000000), FILE_SHARE_READ (1), OPEN_EXISTING (3), ?e
  assert.match(macroBlock, /\$\{FileExists\}\s+"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/);
  assert.match(
    macroBlock,
    /System::Call\s+'kernel32::CreateFileW\(w\s+"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe",\s*i\s+0x40000000,\s*i\s+1,\s*p\s+0,\s*i\s+3,\s*i\s+0x80,\s*p\s+0\)\s*p\s*\.r0\s*\?e'/,
  );

  // ?e must be popped unconditionally into $1 immediately after CreateFileW
  const callIdx = macroBlock.indexOf('kernel32::CreateFileW');
  const afterCall = macroBlock.slice(callIdx);
  const nextLine = afterCall.split(/\r?\n/)[1]?.trim() ?? '';
  assert.equal(nextLine, 'Pop $1', 'CreateFileW ?e error code must be popped unconditionally into $1');

  // Checks INVALID_HANDLE_VALUE (-1), ERROR_SHARING_VIOLATION (32), and closes valid handles
  assert.match(macroBlock, /\$\{If\}\s+\$0\s+P=\s+-1/);
  assert.match(macroBlock, /\$\{If\}\s+\$1\s*=\s*32/);
  assert.match(macroBlock, /kernel32::CloseHandle\(p r0\)/);

  // UpdateMode wait (60 x 200ms = 12s) with single DetailPrint, silent console abort, Retry/Cancel dialog
  assert.match(macroBlock, /\$\{If\}\s+\$UpdateMode\s*=\s*1/);
  assert.match(macroBlock, /DetailPrint\s+"\$\(waitingForAppExit\)"/);
  assert.match(macroBlock, /Push\s+60/);
  assert.match(macroBlock, /Sleep\s+200/);
  assert.match(macroBlock, /\$\{If\}\s+\$\{Silent\}/);
  assert.match(macroBlock, /kernel32::AttachConsole/);
  assert.match(macroBlock, /FileWrite\s+\$0\s+"\$\(targetAppRunning\)/);
  assert.match(
    macroBlock,
    /MessageBox\s+MB_ICONEXCLAMATION\|MB_RETRYCANCEL\s+"\$\(targetAppRunningRetry\)"\s+IDRETRY\s+retry_wait/,
  );
  assert.match(macroBlock, /Abort\s+"\$\(targetAppRunningAbort\)"/);

  // retry_wait performs an immediate check plus brief 1.6s grace poll (Push 8) and loops back
  const retryWaitBlock = extractBlock(macroBlock, 'retry_wait:', 'Goto prompt_loop');
  assert.match(retryWaitBlock, /Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked/);
  assert.match(retryWaitBlock, /Push\s+8[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermPollTargetUnlock/);
});

test('UPD-01 guard runs before NSIS_HOOK_PREINSTALL and before NSIS_HOOK_PREUNINSTALL / Delete', () => {
  const installSec = extractBlock(INSTALLER_NSI, 'Section Install', 'SectionEnd');
  const guardInstallAt = installSec.indexOf('Call ZTermWaitOrPromptTargetBinary');
  const setOutPathAt = installSec.indexOf('SetOutPath $INSTDIR');
  const preInstallHookAt = installSec.indexOf('NSIS_HOOK_PREINSTALL');
  const copyExeAt = installSec.indexOf('File "${MAINBINARYSRCPATH}"');
  assert.notEqual(guardInstallAt, -1);
  assert.ok(guardInstallAt < setOutPathAt, 'install guard runs before SetOutPath $INSTDIR');
  assert.ok(guardInstallAt < preInstallHookAt, 'install guard runs before NSIS_HOOK_PREINSTALL');
  assert.ok(guardInstallAt < copyExeAt, 'install guard runs before overwriting main executable');

  const uninstallSec = extractBlock(INSTALLER_NSI, 'Section Uninstall', 'SectionEnd');
  const guardUninstallAt = uninstallSec.indexOf('Call un.ZTermWaitOrPromptTargetBinary');
  const preUninstallHookAt = uninstallSec.indexOf('NSIS_HOOK_PREUNINSTALL');
  const deleteExeAt = uninstallSec.indexOf('Delete "$INSTDIR\\${MAINBINARYNAME}.exe"');
  assert.notEqual(guardUninstallAt, -1);
  assert.ok(guardUninstallAt < preUninstallHookAt, 'uninstall guard runs before NSIS_HOOK_PREUNINSTALL');
  assert.ok(guardUninstallAt < deleteExeAt, 'uninstall guard runs before deleting main executable');
});

test('UPD-02 dual-install fallback uses shared explicit-mode detection in .onInit and un.onInit', () => {
  const detectMacro = extractBlock(
    INSTALLER_NSI,
    '!macro ZTERM_HAS_EXPLICIT_INSTALL_MODE OUT_VAR',
    '!macroend',
  );
  assert.match(detectMacro, /\$\{GetOptions\}\s+\$CMDLINE\s+"\/AllUsers"/);
  assert.match(detectMacro, /\$\{GetOptions\}\s+\$CMDLINE\s+"\/CurrentUser"/);

  const onInit = extractBlock(INSTALLER_NSI, 'Function .onInit', 'FunctionEnd');
  const clearCompatIdx = onInit.indexOf(
    'System::Call \'kernel32::SetEnvironmentVariableW(w "__COMPAT_LAYER", p 0)\'',
  );
  const firstGetOptionsIdx = onInit.indexOf('${GetOptions}');
  assert.notEqual(clearCompatIdx, -1, '.onInit must clear inherited __COMPAT_LAYER');
  assert.ok(
    clearCompatIdx < firstGetOptionsIdx,
    '.onInit clears __COMPAT_LAYER at the very top before parsing options or spawning children',
  );
  const multiInitAt = onInit.indexOf('!insertmacro MULTIUSER_INIT');
  const initDetectAt = onInit.indexOf('!insertmacro ZTERM_HAS_EXPLICIT_INSTALL_MODE');
  assert.notEqual(multiInitAt, -1);
  assert.ok(initDetectAt > multiInitAt, '.onInit fallback runs right after MULTIUSER_INIT');
  assert.match(onInit, /\$MultiUser\.InstallMode\s*==\s*"CurrentUser"/);
  assert.match(onInit, /\$MultiUser\.Privileges\s*==\s*"Admin"/);
  assert.match(onInit, /\$MultiUser\.Privileges\s*==\s*"Power"/);
  assert.match(onInit, /ReadRegStr\s+\$1\s+HKLM\s+"\$\{UNINSTKEY\}"\s+"AllUsers"/);
  assert.match(onInit, /Call\s+MultiUser\.InstallMode\.AllUsers/);

  const stripMacro = extractBlock(
    INSTALLER_NSI,
    '!macro ZTERM_STRIP_TRAILING_BACKSLASH VAR',
    '!macroend',
  );
  assert.match(stripMacro, /StrLen\s+\$R9\s+\$\{VAR\}/);
  assert.match(stripMacro, /\$\{If\}\s+\$R9\s*=\s*3[\s\S]*?\$\{If\}\s+\$R9\s*==\s*":\\"\s*[\s\S]*?\$\{Break\}/);

  const unOnInit = extractBlock(INSTALLER_NSI, 'Function un.onInit', 'FunctionEnd');
  const multiUninitAt = unOnInit.indexOf('!insertmacro MULTIUSER_UNINIT');
  const uninitDetectAt = unOnInit.indexOf('!insertmacro ZTERM_HAS_EXPLICIT_INSTALL_MODE');
  assert.notEqual(multiUninitAt, -1);
  assert.ok(uninitDetectAt > multiUninitAt, 'un.onInit fallback runs right after MULTIUSER_UNINIT');
  assert.match(unOnInit, /ZTERM_STRIP_TRAILING_BACKSLASH/);
  assert.match(unOnInit, /ReadRegStr\s+\$2\s+HKLM\s+"\$\{MANUPRODUCTKEY\}"\s+""/);
  assert.match(unOnInit, /ReadRegStr\s+\$3\s+HKCU\s+"\$\{MANUPRODUCTKEY\}"\s+""/);
  assert.match(unOnInit, /ReadRegStr\s+\$R2\s+HKLM\s+"\$\{UNINSTKEY\}"\s+"UninstallString"/);
  assert.match(unOnInit, /ReadRegStr\s+\$R3\s+HKCU\s+"\$\{UNINSTKEY\}"\s+"UninstallString"/);
  assert.match(
    unOnInit,
    /\$MultiUser\.Privileges\s*==\s*"Admin"[\s\S]*?\$MultiUser\.Privileges\s*==\s*"Power"[\s\S]*?StrCpy\s+\$R1\s+1/,
  );
  assert.match(
    unOnInit,
    /\$\{If\}\s+\$2\s*!=\s*""[\s\S]*?\$\{AndIf\}\s+\$1\s*==\s*\$2[\s\S]*?\$\{AndIf\}\s+\$R1\s*=\s*1[\s\S]*?\$\{AndIf\}\s+\$R2\s*!=\s*""[\s\S]*?Call\s+un\.MultiUser\.InstallMode\.AllUsers[\s\S]*?\$\{ElseIf\}\s+\$3\s*!=\s*""[\s\S]*?\$\{AndIf\}\s+\$1\s*==\s*\$3[\s\S]*?\$\{AndIf\}\s+\$R3\s*!=\s*""[\s\S]*?Call\s+un\.MultiUser\.InstallMode\.CurrentUser/,
  );
});

test('header patch notes and inline "; ZTerm patch" markers are present', () => {
  assert.match(INSTALLER_NSI, /; 3\. Target-binary lock guard \(UPD-01\)/);
  assert.match(INSTALLER_NSI, /; 4\. Dual-install MultiUser fallback \(UPD-02\)/);
  const inlineMarkers = INSTALLER_NSI.match(/; ZTerm patch/g) ?? [];
  assert.ok(inlineMarkers.length >= 6, `expected inline ; ZTerm patch markers, found ${inlineMarkers.length}`);
});

test('SimpChinese.nsh and English.nsh share exact LangString key parity and target-guard messages', () => {
  const zh = parseLangStrings(ZH_NSH, 'LANG_SIMPCHINESE');
  const en = parseLangStrings(EN_NSH, 'LANG_ENGLISH');
  assert.deepEqual([...zh.keys()].sort(), [...en.keys()].sort());

  for (const key of [
    'waitingForAppExit',
    'targetAppRunning',
    'targetAppRunningRetry',
    'targetAppRunningAbort',
  ]) {
    for (const [lang, map] of [
      ['SimpChinese', zh],
      ['English', en],
    ]) {
      const val = map.get(key);
      assert.ok(val, `${lang}.nsh missing ${key}`);
      assert.ok(val.includes('${PRODUCTNAME}'), `${lang}.nsh ${key} must name \${PRODUCTNAME}`);
      assert.ok(val.includes('$INSTDIR'), `${lang}.nsh ${key} must name $INSTDIR`);
    }
  }
});
