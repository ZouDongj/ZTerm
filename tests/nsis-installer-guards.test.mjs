// Static contract tests for the vendored NSIS template and language files:
// - UPD-01: directory-scoped CreateFileW target lock guard, zero KillProcess /
//   CheckIfAppIsRunning, two-stage path-verified close prompt (WM_CLOSE first,
//   then user-confirmed handle-verified TerminateProcess), placed before
//   NSIS_HOOK_PREINSTALL and in Uninstall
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

test('NSIS scripts never invoke CheckIfAppIsRunning, KillProcess, FindProcess, or image-name killing', () => {
  for (const [name, raw] of [
    ['installer.nsi', INSTALLER_NSI],
    ['installer.nsh', INSTALLER_NSH],
  ]) {
    const code = stripComments(raw);
    const codeLower = code.toLowerCase();
    for (const forbidden of [
      'CheckIfAppIsRunning',
      'KillProcessCurrentUser',
      'KillProcess',
      'FindProcessCurrentUser',
      'FindProcess',
      'taskkill',
      'Stop-Process',
      'System::Get',
      'lstrcmpiW',
    ]) {
      assert.equal(
        codeLower.includes(forbidden.toLowerCase()),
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
  const macroCode = stripComments(macroBlock);
  assert.match(INSTALLER_NSI, /!insertmacro DEFINE_ZTERM_TARGET_GUARD ""/);
  assert.match(INSTALLER_NSI, /!insertmacro DEFINE_ZTERM_TARGET_GUARD "un\."/);

  // CreateFileW probe with GENERIC_WRITE (0x40000000), FILE_SHARE_READ (1), OPEN_EXISTING (3), ?e
  assert.match(macroCode, /\$\{FileExists\}\s+"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/);
  assert.match(
    macroCode,
    /System::Call\s+'kernel32::CreateFileW\(w\s+"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe",\s*i\s+0x40000000,\s*i\s+1,\s*p\s+0,\s*i\s+3,\s*i\s+0x80,\s*p\s+0\)\s*p\s*\.r0\s*\?e'/,
  );

  // ?e must be popped unconditionally into $1 immediately after CreateFileW
  const callIdx = macroCode.indexOf('kernel32::CreateFileW');
  const afterCall = macroCode.slice(callIdx);
  const nextLine = afterCall.split(/\r?\n/)[1]?.trim() ?? '';
  assert.equal(nextLine, 'Pop $1', 'CreateFileW ?e error code must be popped unconditionally into $1');

  // Checks INVALID_HANDLE_VALUE (-1), ERROR_SHARING_VIOLATION (32), and closes valid handles
  assert.match(macroCode, /\$\{If\}\s+\$0\s+P=\s+-1/);
  assert.match(macroCode, /\$\{If\}\s+\$1\s*=\s*32/);
  assert.match(macroCode, /kernel32::CloseHandle\(p r0\)/);

  // UpdateMode wait (60 x 200ms = 12s) and silent fail-closed console abort remain untouched
  assert.match(macroCode, /\$\{If\}\s+\$UpdateMode\s*=\s*1/);
  assert.match(macroCode, /DetailPrint\s+"\$\(waitingForAppExit\)"/);
  assert.match(macroCode, /Push\s+60/);
  assert.match(macroCode, /Sleep\s+200/);
  assert.match(macroCode, /\$\{If\}\s+\$\{Silent\}/);
  assert.match(macroCode, /kernel32::AttachConsole/);
  assert.match(macroCode, /FileWrite\s+\$0\s+"\$\(targetAppRunning\)/);

  // Stage 1 prompt: Yes (graceful WM_CLOSE), No (retry_wait), Cancel (default via MB_DEFBUTTON3 -> Abort)
  assert.match(
    macroCode,
    /MessageBox\s+MB_ICONEXCLAMATION\|MB_YESNOCANCEL\|MB_DEFBUTTON3\s+"\$\(targetAppRunningPrompt\)"\s+IDYES\s+graceful_close\s+IDNO\s+retry_wait/,
  );
  assert.match(macroCode, /Abort\s+"\$\(targetAppRunningAbort\)"/);

  // retry_wait performs an immediate check plus brief 1.6s grace poll (Push 8) and loops back
  const retryWaitBlock = extractBlock(macroCode, 'retry_wait:', 'Goto prompt_loop');
  assert.match(retryWaitBlock, /Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked/);
  assert.match(retryWaitBlock, /Push\s+8[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermPollTargetUnlock/);
});

test('UPD-01 targeted close resolves canonical paths, posts bounded WM_CLOSE first, and verifies handle before TerminateProcess', () => {
  const macroBlock = extractBlock(
    INSTALLER_NSI,
    '!macro DEFINE_ZTERM_TARGET_GUARD UNPREFIX',
    '!macroend',
  );
  const macroCode = stripComments(macroBlock);

  // Canonical target path resolution: FILE_READ_ATTRIBUTES CreateFileW + GetFinalPathNameByHandleW before GetFullPathNameW fallback, with < 1020 truncation guards
  const canonFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermResolveCanonicalTargetPath',
    'FunctionEnd',
  );
  const createAttrAt = canonFn.indexOf('CreateFileW(w r3, i 0x80, i 7, p 0, i 3, i 0x80, p 0)');
  const finalPathAt = canonFn.indexOf('GetFinalPathNameByHandleW');
  const fullPathAt = canonFn.indexOf('GetFullPathNameW');
  const normalizeAt = canonFn.indexOf('ZTermNormalizeWin32Path');
  assert.notEqual(createAttrAt, -1);
  assert.ok(createAttrAt < finalPathAt, 'CreateFileW(FILE_READ_ATTRIBUTES) precedes GetFinalPathNameByHandleW');
  assert.ok(finalPathAt < fullPathAt, 'GetFinalPathNameByHandleW precedes GetFullPathNameW fallback');
  assert.ok(fullPathAt < normalizeAt, 'resolved path passes through ZTermNormalizeWin32Path');
  assert.equal((canonFn.match(/\$\{AndIf\}\s+\$3\s*<\s*1020/g) ?? []).length, 2, 'canonical resolution enforces < 1020 truncation guard on both Win32 path APIs');

  const normFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermNormalizeWin32Path',
    'FunctionEnd',
  );
  const uncAt = normFn.indexOf('\\\\?\\UNC\\');
  const dosAt = normFn.indexOf('\\\\?\\', uncAt + 1);
  assert.notEqual(uncAt, -1);
  assert.ok(dosAt > uncAt, '\\\\?\\UNC\\ normalization precedes \\\\?\\ stripping');

  // PID enumeration via K32EnumProcesses with buffer resize
  const enumFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermEnumerateProcessIds',
    'FunctionEnd',
  );
  assert.match(enumFn, /kernel32::K32EnumProcesses/);
  assert.match(enumFn, /IntOp\s+\$2\s+\$2\s*\*\s*4/);
  assert.match(enumFn, /System::Free\s+\$1/);

  // Handle-scoped QueryFullProcessImageNameW + ordinal CompareStringOrdinal verification with < 1020 guard
  const matchFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermProcessHandleMatchesTarget',
    'FunctionEnd',
  );
  const queryImgAt = matchFn.indexOf('QueryFullProcessImageNameW');
  const cmpAt = matchFn.indexOf('kernel32::CompareStringOrdinal(w r2, i -1, w r4, i -1, i 1) i .r3');
  assert.notEqual(queryImgAt, -1);
  assert.notEqual(cmpAt, -1);
  assert.ok(queryImgAt < cmpAt, 'QueryFullProcessImageNameW runs before ordinal CompareStringOrdinal');
  assert.match(matchFn, /\$\{AndIf\}\s+\$3\s*<\s*1020/);
  assert.match(matchFn, /\$\{If\}\s+\$3\s*=\s*2/);

  // Top-level window WM_CLOSE enumeration via bounded FindWindowExW + GetWindowThreadProcessId + IsWindowVisible + WS_EX_TOOLWINDOW exclusion before PostMessageW returning postedCount
  const postCloseFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermPostCloseToPidWindows',
    'FunctionEnd',
  );
  assert.match(postCloseFn, /\$\{DoWhile\}\s+\$3\s*<\s*16384/);
  const findWinAt = postCloseFn.indexOf('user32::FindWindowExW');
  const winPidAt = postCloseFn.indexOf('user32::GetWindowThreadProcessId');
  const visAt = postCloseFn.indexOf('user32::IsWindowVisible');
  const exStyleAt = postCloseFn.indexOf('user32::GetWindowLongW(p r1, i -20)');
  const toolMaskAt = postCloseFn.indexOf('IntOp $7 $7 & 0x80');
  const toolZeroAt = postCloseFn.indexOf('${If} $7 = 0', toolMaskAt);
  const postMsgAt = postCloseFn.indexOf('user32::PostMessageW(p r3, i 0x0010, p 0, p 0) i .r7');
  assert.notEqual(findWinAt, -1);
  assert.notEqual(visAt, -1);
  assert.notEqual(exStyleAt, -1);
  assert.notEqual(toolMaskAt, -1);
  assert.notEqual(toolZeroAt, -1);
  assert.notEqual(postMsgAt, -1);
  assert.ok(
    findWinAt < winPidAt && winPidAt < visAt && visAt < exStyleAt && exStyleAt < toolMaskAt && toolMaskAt < toolZeroAt && toolZeroAt < postMsgAt,
    'FindWindowExW -> GetWindowThreadProcessId -> IsWindowVisible -> GetWindowLongW(-20) & 0x80 exclusion -> PostMessageW(WM_CLOSE)',
  );
  const postMsgReturnSlice = postCloseFn.slice(postMsgAt);
  assert.match(postMsgReturnSlice, /\$\{If\}\s+\$7\s*<>\s*0[\s\S]*?IntOp\s+\$5\s+\$5\s*\+\s*1/);
  assert.match(postCloseFn, /System::Free\s+\$6/);

  // Unified DRY process operator: single K32EnumProcesses loop, mode 0 = 0x00101000 + sequential WaitForSingleObject (80 x 200ms = 16s), mode 1 = 0x1001 + handle-verified TerminateProcess
  assert.equal(macroCode.includes('ZTermGracefulCloseTargetProcesses'), false, 'duplicate graceful loop removed');
  assert.equal(macroCode.includes('ZTermForceTerminateTargetProcesses'), false, 'duplicate force loop removed');
  assert.equal(
    (macroCode.match(/Call\s+\$\{UNPREFIX\}ZTermEnumerateProcessIds/g) ?? []).length,
    1,
    'K32EnumProcesses enumeration loop lives in one shared ZTermOperateTargetProcesses helper',
  );

  const opFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermOperateTargetProcesses',
    'FunctionEnd',
  );
  assert.match(opFn, /kernel32::GetCurrentProcessId/);

  // Fail-closed mode -> access mask mapping (0 => 0x00101000, 1 => 0x1001, unknown => operate_cleanup)
  const maskDispatchBlock = extractBlock(opFn, '${If} $R1 = 0', '${EndIf}');
  assert.match(maskDispatchBlock, /StrCpy\s+\$R2\s+0x00101000[\s\S]*?\$\{ElseIf\}\s+\$R1\s*=\s*1[\s\S]*?StrCpy\s+\$R2\s+0x1001[\s\S]*?\$\{Else\}[\s\S]*?Goto\s+operate_cleanup/);
  assert.match(opFn, /\$\{If\}\s+\$R2\s*=\s*0[\s\S]*?Goto\s+operate_cleanup/);
  assert.equal((opFn.match(/OpenProcess/g) ?? []).length, 1, 'ZTermOperateTargetProcesses opens each PID handle once');

  const enumCallAt = opFn.indexOf('Call ${UNPREFIX}ZTermEnumerateProcessIds');
  const openProcAt = opFn.indexOf('OpenProcess(i R2, i 0, i r6)');
  const verifyHandleAt = opFn.indexOf('Call ${UNPREFIX}ZTermProcessHandleMatchesTarget');
  const matchGateAt = opFn.indexOf('${If} $8 = 1', verifyHandleAt);

  // Explicit mode 0 vs mode 1 action dispatch inside matched handle gate
  const mode0Block = extractBlock(opFn.slice(matchGateAt), '${If} $R1 = 0', '${ElseIf} $R1 = 1');
  assert.match(mode0Block, /Call\s+\$\{UNPREFIX\}ZTermPostCloseToPidWindows/);
  const budgetMatch = mode0Block.match(/StrCpy\s+\$R3\s+(\d+)\s*[\r\n]+\s*\$\{DoWhile\}\s+\$R3\s*>\s*0/);
  assert.ok(budgetMatch && Number(budgetMatch[1]) >= 80, 'mode 0 resets per-instance 16s (80 x 200ms) WaitForSingleObject budget');
  assert.match(mode0Block, /kernel32::WaitForSingleObject\(p r7, i 200\) i \.r8[\s\S]*?\$\{If\}\s+\$8\s*<>\s*258[\s\S]*?\$\{Break\}/);
  assert.equal(mode0Block.includes('TerminateProcess'), false, 'mode 0 branch must never call TerminateProcess');

  const mode1Slice = opFn.slice(matchGateAt + mode0Block.length - '${ElseIf} $R1 = 1'.length);
  const mode1Block = extractBlock(mode1Slice, '${ElseIf} $R1 = 1', '${EndIf}');
  assert.match(mode1Block, /kernel32::TerminateProcess\(p r7, i 1\) i \.r8/);
  assert.equal((opFn.match(/TerminateProcess/g) ?? []).length, 1, 'only mode 1 branch invokes TerminateProcess');

  const postCloseCallAt = opFn.indexOf('Call ${UNPREFIX}ZTermPostCloseToPidWindows', matchGateAt);
  const waitObjAt = opFn.indexOf('kernel32::WaitForSingleObject(p r7, i 200)', postCloseCallAt);
  const terminateAt = opFn.indexOf('kernel32::TerminateProcess(p r7, i 1) i .r8', matchGateAt);
  const closeProcAt = opFn.indexOf('kernel32::CloseHandle(p r7)');
  assert.notEqual(enumCallAt, -1);
  assert.notEqual(openProcAt, -1);
  assert.notEqual(matchGateAt, -1);
  assert.notEqual(postCloseCallAt, -1);
  assert.notEqual(waitObjAt, -1);
  assert.notEqual(terminateAt, -1);
  assert.notEqual(closeProcAt, -1);
  assert.ok(
    enumCallAt < openProcAt &&
      openProcAt < verifyHandleAt &&
      verifyHandleAt < matchGateAt &&
      matchGateAt < postCloseCallAt &&
      postCloseCallAt < waitObjAt &&
      waitObjAt < closeProcAt &&
      matchGateAt < terminateAt &&
      terminateAt < closeProcAt,
    'zero-TOCTOU sequence: K32EnumProcesses -> OpenProcess -> QueryFullProcessImageNameW -> ${If} $8 = 1 -> WM_CLOSE+WaitForSingleObject / TerminateProcess -> CloseHandle',
  );
  assert.match(opFn, /System::Free\s+\$3/);
  assert.match(opFn, /System::Free\s+\$1/);

  // Exact interactive prompt flow ordering, silent pre-checks, stale-lock rechecks, 16s graceful cap, and fast paths
  const waitFn = extractBlock(
    macroCode,
    'Function ${UNPREFIX}ZTermWaitOrPromptTargetBinary',
    'FunctionEnd',
  );
  const silentIfAt = waitFn.indexOf('${If} ${Silent}');
  const silentAbortAt = waitFn.indexOf('Abort', silentIfAt);
  const firstMsgBoxAt = waitFn.indexOf('MessageBox');
  const firstOpCallAt = waitFn.indexOf('Call ${UNPREFIX}ZTermOperateTargetProcesses');
  assert.notEqual(silentIfAt, -1);
  assert.ok(
    silentAbortAt < firstMsgBoxAt && silentAbortAt < firstOpCallAt,
    '${If} ${Silent} + Abort precedes MessageBox and ZTermOperateTargetProcesses',
  );

  const promptPreBlock = extractBlock(waitFn, 'prompt_loop:', 'MessageBox MB_ICONEXCLAMATION|MB_YESNOCANCEL|MB_DEFBUTTON3');
  assert.match(promptPreBlock, /Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked[\s\S]*?\$\{If\}\s+\$0\s*=\s*0[\s\S]*?Goto\s+done/);

  const gracefulBlock = extractBlock(waitFn, 'graceful_close:', 'force_close:');
  assert.match(gracefulBlock, /Push\s+0[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermOperateTargetProcesses[\s\S]*?Pop\s+\$1[\s\S]*?Pop\s+\$2/);
  assert.match(
    gracefulBlock,
    /\$\{If\}\s+\$1\s*=\s*0[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked[\s\S]*?MessageBox\s+MB_OK\|MB_ICONEXCLAMATION\s+"\$\(targetAppTerminateFailed\)"[\s\S]*?Goto\s+prompt_loop/,
  );
  assert.match(
    gracefulBlock,
    /\$\{If\}\s+\$2\s*=\s*0[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked[\s\S]*?\$\{Else\}[\s\S]*?kernel32::GetTickCount64[\s\S]*?System::Int64Op[\s\S]*?L<\s*16000[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermPollTargetUnlock/,
  );
  assert.match(
    gracefulBlock,
    /MessageBox\s+MB_ICONEXCLAMATION\|MB_YESNO\|MB_DEFBUTTON2\s+"\$\(targetAppForceCloseConfirm\)"\s+IDYES\s+force_close[\s\S]*?Goto\s+prompt_loop/,
  );

  const forceBlock = extractBlock(waitFn, 'force_close:', 'retry_wait:');
  const forcePreLockAt = forceBlock.indexOf('Call ${UNPREFIX}ZTermIsTargetBinaryLocked');
  const forceProcCallAt = forceBlock.indexOf('Call ${UNPREFIX}ZTermOperateTargetProcesses');
  assert.notEqual(forcePreLockAt, -1);
  assert.ok(forcePreLockAt < forceProcCallAt, 'force_close rechecks lock at top before terminating');
  assert.match(
    forceBlock,
    /Push\s+1[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermOperateTargetProcesses[\s\S]*?Pop\s+\$1[\s\S]*?Pop\s+\$2[\s\S]*?\$\{If\}\s+\$2\s*=\s*0[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermIsTargetBinaryLocked[\s\S]*?MessageBox\s+MB_OK\|MB_ICONEXCLAMATION\s+"\$\(targetAppTerminateFailed\)"[\s\S]*?Goto\s+prompt_loop/,
  );
  assert.match(forceBlock, /Push\s+15[\s\S]*?Call\s+\$\{UNPREFIX\}ZTermPollTargetUnlock/);
  assert.match(forceBlock, /MessageBox\s+MB_OK\|MB_ICONEXCLAMATION\s+"\$\(targetAppTerminateFailed\)"/);
  assert.match(forceBlock, /Goto\s+prompt_loop/);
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
  assert.equal(zh.has('targetAppRunningRetry'), false, 'obsolete targetAppRunningRetry key removed');

  for (const key of [
    'waitingForAppExit',
    'targetAppRunning',
    'targetAppRunningPrompt',
    'targetAppForceCloseConfirm',
    'targetAppTerminateFailed',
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
