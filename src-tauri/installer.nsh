; ZTerm NSIS installer hooks (Tauri 2.11 NSIS_HOOK_* macros)
; Remove legacy Electron runtime leftovers (keep the data/ user data directory)

!ifndef ZTERM_LEGACY_DATA_SDDL
  !define ZTERM_LEGACY_DATA_SDDL "D:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;0x1200a9;;;S-1-5-32-545)(A;;0x1200a9;;;S-1-3-4)"
!endif

Var _ZTermAclSD
Var _ZTermAclInfoBuf
Var _ZTermAclFindBuf
Var _ZTermAclPathBuf
Var _ZTermAclRootPrefix

; Walk a node and its descendants via Win32 handles without following reparse
; points: opens with FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
; (0x02200000), inspects BY_HANDLE_FILE_INFORMATION on the open handle, verifies
; GetFinalPathNameByHandleW containment under the root directory before
; touching ACLs, locks reparse points on the link handle without descending,
; skips hardlinks (nNumberOfLinks > 1), and applies the protected SD via
; SetKernelObjectSecurity (DACL_SECURITY_INFORMATION = 4) strictly to the single
; open handle before descending into child entries.
Function _ZTermRestrictLegacyDataNode
  Exch $0 ; path
  Exch 1
  Exch $1 ; depth
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9

  ${If} $1 > 64
    DetailPrint "Skipping legacy data entry beyond maximum depth: $0"
    StrCpy $9 0
    Goto _zterm_node_done
  ${EndIf}

  ; READ_CONTROL | WRITE_DAC (0x00060000), FILE_SHARE_READ|WRITE|DELETE (7),
  ; OPEN_EXISTING (3), FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT (0x02200000).
  System::Call 'kernel32::CreateFileW(w r0, i 0x00060000, i 7, p 0, i 3, i 0x02200000, p 0) p .r4 ?e'
  Pop $5
  ${If} $4 P= -1
  ${OrIf} $4 P= 0
    ${If} $5 = 2 ; ERROR_FILE_NOT_FOUND
      StrCpy $9 0
      Goto _zterm_node_done
    ${ElseIf} $5 != 0
      StrCpy $9 $5
    ${Else}
      StrCpy $9 5 ; ERROR_ACCESS_DENIED
    ${EndIf}
    Goto _zterm_node_fail
  ${EndIf}

  System::Call 'kernel32::GetFileInformationByHandle(p r4, p $_ZTermAclInfoBuf) i .r5 ?e'
  Pop $6
  ${If} $5 = 0
    System::Call 'kernel32::CloseHandle(p r4)'
    ${If} $6 != 0
      StrCpy $9 $6
    ${Else}
      StrCpy $9 1
    ${EndIf}
    Goto _zterm_node_fail
  ${EndIf}

  System::Call '*$_ZTermAclInfoBuf(i .r5)'
  IntOp $6 $5 & 0x00000400 ; FILE_ATTRIBUTE_REPARSE_POINT
  ${If} $1 = 0
    ${If} $6 != 0
      ; Root itself is a reparse point: lock the link handle only without descending.
      System::Call 'advapi32::SetKernelObjectSecurity(p r4, i 4, p $_ZTermAclSD) i .r6 ?e'
      Pop $9
      System::Call 'kernel32::CloseHandle(p r4)'
      ${If} $6 = 0
        ${If} $9 = 0
          StrCpy $9 5
        ${EndIf}
        Goto _zterm_node_fail
      ${EndIf}
      DetailPrint "Locked reparse point without descending: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}

    System::Call 'kernel32::GetFinalPathNameByHandleW(p r4, p $_ZTermAclPathBuf, i 1016, i 0) i .r6 ?e'
    Pop $7
    ${If} $6 = 0
      System::Call 'kernel32::CloseHandle(p r4)'
      ${If} $7 != 0
        StrCpy $9 $7
      ${Else}
        StrCpy $9 5
      ${EndIf}
      Goto _zterm_node_fail
    ${EndIf}
    ${If} $6 >= 1016
      System::Call 'kernel32::CloseHandle(p r4)'
      StrCpy $9 206 ; ERROR_FILENAME_EXCED_RANGE
      Goto _zterm_node_fail
    ${EndIf}
    System::Call '*$_ZTermAclPathBuf(&w1020 .r6)'
    StrCpy $7 $6 1 -1
    ${If} $7 == "\"
      StrCpy $_ZTermAclRootPrefix "$6"
    ${Else}
      StrCpy $_ZTermAclRootPrefix "$6\"
    ${EndIf}
  ${Else}
    ; Verify canonical handle containment under the root directory before any ACL write.
    System::Call 'kernel32::GetFinalPathNameByHandleW(p r4, p $_ZTermAclPathBuf, i 1016, i 0) i .r6 ?e'
    Pop $7
    ${If} $6 = 0
      System::Call 'kernel32::CloseHandle(p r4)'
      ${If} $7 != 0
        StrCpy $9 $7
      ${Else}
        StrCpy $9 5
      ${EndIf}
      Goto _zterm_node_fail
    ${EndIf}
    ${If} $6 >= 1016
      System::Call 'kernel32::CloseHandle(p r4)'
      DetailPrint "Skipping legacy data entry beyond path length limit: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}
    System::Call '*$_ZTermAclPathBuf(&w1020 .r6)'
    StrLen $7 $_ZTermAclRootPrefix
    StrCpy $8 $6 $7
    ${If} $8 != $_ZTermAclRootPrefix
      System::Call 'kernel32::CloseHandle(p r4)'
      DetailPrint "Skipping legacy data entry outside data root: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}

    IntOp $6 $5 & 0x00000400 ; FILE_ATTRIBUTE_REPARSE_POINT
    ${If} $6 != 0
      System::Call 'advapi32::SetKernelObjectSecurity(p r4, i 4, p $_ZTermAclSD) i .r6 ?e'
      Pop $9
      System::Call 'kernel32::CloseHandle(p r4)'
      ${If} $6 = 0
        ${If} $9 = 0
          StrCpy $9 5
        ${EndIf}
        Goto _zterm_node_fail
      ${EndIf}
      DetailPrint "Locked reparse point without descending: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}
  ${EndIf}

  ; Non-directory files with hardlink count > 1 share external inodes: leave unchanged.
  IntOp $6 $5 & 0x00000010 ; FILE_ATTRIBUTE_DIRECTORY
  ${If} $6 = 0
    IntOp $7 $_ZTermAclInfoBuf + 40 ; offsetof(BY_HANDLE_FILE_INFORMATION, nNumberOfLinks)
    System::Call '*$7(i .r7)'
    ${If} $7 > 1
      System::Call 'kernel32::CloseHandle(p r4)'
      DetailPrint "Skipping hardlinked legacy data file: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}
  ${EndIf}

  ; DACL_SECURITY_INFORMATION (4): applies _ZTermAclSD strictly to this single open handle.
  System::Call 'advapi32::SetKernelObjectSecurity(p r4, i 4, p $_ZTermAclSD) i .r6 ?e'
  Pop $9
  System::Call 'kernel32::CloseHandle(p r4)'
  ${If} $6 = 0
    ${If} $9 = 0
      StrCpy $9 5 ; ERROR_ACCESS_DENIED
    ${EndIf}
    Goto _zterm_node_fail
  ${EndIf}

  IntOp $6 $5 & 0x00000010 ; FILE_ATTRIBUTE_DIRECTORY
  ${If} $6 != 0
    StrLen $6 $0
    ${If} $6 >= 1000
      DetailPrint "Skipping legacy data directory beyond path length limit: $0"
      StrCpy $9 0
      Goto _zterm_node_done
    ${EndIf}
    StrCpy $6 "$0\*"
    System::Call 'kernel32::FindFirstFileW(w r6, p $_ZTermAclFindBuf) p .r7 ?e'
    Pop $8
    ${If} $7 P= -1
    ${OrIf} $7 P= 0
      ${If} $8 != 0
        StrCpy $9 $8
      ${Else}
        StrCpy $9 5
      ${EndIf}
      Goto _zterm_node_fail
    ${EndIf}

    ${Do}
      IntOp $8 $_ZTermAclFindBuf + 44 ; offsetof(WIN32_FIND_DATAW, cFileName)
      System::Call '*$8(&w260 .r8)'
      ${If} $8 != "."
      ${AndIf} $8 != ".."
        StrLen $6 "$0\$8"
        ${If} $6 >= 1000
          DetailPrint "Skipping legacy data entry beyond path length limit: $0\$8"
        ${Else}
          IntOp $6 $1 + 1
          Push $6
          Push "$0\$8"
          Call _ZTermRestrictLegacyDataNode
          Pop $9
          ${If} $9 != 0
            System::Call 'kernel32::FindClose(p r7)'
            Goto _zterm_node_done
          ${EndIf}
        ${EndIf}
      ${EndIf}

      System::Call 'kernel32::FindNextFileW(p r7, p $_ZTermAclFindBuf) i .r6 ?e'
      Pop $8
      ${If} $6 = 0
        System::Call 'kernel32::FindClose(p r7)'
        ${If} $8 = 18 ; ERROR_NO_MORE_FILES
          ${ExitDo}
        ${EndIf}
        ${If} $8 != 0
          StrCpy $9 $8
        ${Else}
          StrCpy $9 5
        ${EndIf}
        Goto _zterm_node_fail
      ${EndIf}
    ${Loop}
  ${EndIf}

  StrCpy $9 0
  Goto _zterm_node_done

_zterm_node_fail:
  DetailPrint "Failed to update permissions on $0 (error $9)"

_zterm_node_done:
  Push $9
  Exch 10
  Pop $0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
FunctionEnd

Function ZTermRestrictLegacyDataTree
  Exch $0 ; root path
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $6 1

  StrCpy $_ZTermAclSD 0
  System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w "${ZTERM_LEGACY_DATA_SDDL}", i 1, *p .r1, p 0) i .r5 ?e'
  Pop $4
  ${If} $5 = 0
  ${OrIf} $1 P= 0
    ${If} $4 != 0
      StrCpy $6 $4
    ${EndIf}
    Goto _zterm_tree_done
  ${EndIf}
  StrCpy $_ZTermAclSD $1

  StrCpy $2 0 ; bDaclPresent
  StrCpy $3 0 ; pDacl
  StrCpy $4 0 ; bDaclDefaulted
  System::Call 'advapi32::GetSecurityDescriptorDacl(p $_ZTermAclSD, *i .r2, *p .r3, *i .r4) i .r5 ?e'
  Pop $4
  ${If} $5 = 0
    ${If} $4 != 0
      StrCpy $6 $4
    ${Else}
      StrCpy $6 1
    ${EndIf}
    Goto _zterm_tree_free_sd
  ${EndIf}
  ${If} $2 = 0
  ${OrIf} $3 P= 0
    StrCpy $6 1
    Goto _zterm_tree_free_sd
  ${EndIf}

  System::Alloc 52
  Pop $_ZTermAclInfoBuf
  ${If} $_ZTermAclInfoBuf P= 0
    StrCpy $6 8 ; ERROR_NOT_ENOUGH_MEMORY
    Goto _zterm_tree_free_sd
  ${EndIf}

  System::Alloc 592
  Pop $_ZTermAclFindBuf
  ${If} $_ZTermAclFindBuf P= 0
    StrCpy $6 8 ; ERROR_NOT_ENOUGH_MEMORY
    Goto _zterm_tree_free_info
  ${EndIf}

  System::Alloc 2048
  Pop $_ZTermAclPathBuf
  ${If} $_ZTermAclPathBuf P= 0
    StrCpy $6 8 ; ERROR_NOT_ENOUGH_MEMORY
    Goto _zterm_tree_free_find
  ${EndIf}

  ; Normalize root path to extended-length \\?\ form so long paths are not truncated at 260 chars.
  System::Call 'kernel32::GetFullPathNameW(w r0, i 1016, p $_ZTermAclPathBuf, p 0) i .r5 ?e'
  Pop $4
  ${If} $5 = 0
    ${If} $4 != 0
      StrCpy $6 $4
    ${Else}
      StrCpy $6 206
    ${EndIf}
    Goto _zterm_tree_free_path
  ${EndIf}
  ${If} $5 >= 1016
    StrCpy $6 206 ; ERROR_FILENAME_EXCED_RANGE
    Goto _zterm_tree_free_path
  ${EndIf}
  System::Call '*$_ZTermAclPathBuf(&w1020 .r5)'
  StrCpy $4 $5 4
  ${If} $4 != "\\?\"
    StrCpy $4 $5 2
    ${If} $4 == "\\"
      StrCpy $4 $5 "" 2
      StrCpy $5 "\\?\UNC\$4"
    ${Else}
      StrCpy $5 "\\?\$5"
    ${EndIf}
  ${EndIf}
  StrLen $4 $5
  ${If} $4 >= 1016
    StrCpy $6 206 ; ERROR_FILENAME_EXCED_RANGE
    Goto _zterm_tree_free_path
  ${EndIf}

  StrCpy $_ZTermAclRootPrefix ""
  Push 0
  Push $5
  Call _ZTermRestrictLegacyDataNode
  Pop $6

_zterm_tree_free_path:
  System::Free $_ZTermAclPathBuf
  StrCpy $_ZTermAclPathBuf 0
  StrCpy $_ZTermAclRootPrefix ""

_zterm_tree_free_find:
  System::Free $_ZTermAclFindBuf
  StrCpy $_ZTermAclFindBuf 0

_zterm_tree_free_info:
  System::Free $_ZTermAclInfoBuf
  StrCpy $_ZTermAclInfoBuf 0

_zterm_tree_free_sd:
  System::Call 'kernel32::LocalFree(p $_ZTermAclSD)'
  StrCpy $_ZTermAclSD 0

_zterm_tree_done:
  StrCpy $0 $6
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; Remove legacy Electron runtime files (Electron-only, so the Tauri build never shares them)
  ; Note: do not delete the data/ directory (it may contain user data)
  ${If} ${FileExists} "$INSTDIR\resources"
    RMDir /r "$INSTDIR\resources"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\locales"
    RMDir /r "$INSTDIR\locales"
  ${EndIf}
  Delete "$INSTDIR\chrome_100_percent.pak"
  Delete "$INSTDIR\chrome_200_percent.pak"
  Delete "$INSTDIR\d3dcompiler_47.dll"
  Delete "$INSTDIR\dxcompiler.dll"
  Delete "$INSTDIR\dxil.dll"
  Delete "$INSTDIR\ffmpeg.dll"
  Delete "$INSTDIR\icudtl.dat"
  Delete "$INSTDIR\libEGL.dll"
  Delete "$INSTDIR\libGLESv2.dll"
  Delete "$INSTDIR\resources.pak"
  Delete "$INSTDIR\snapshot_blob.bin"
  Delete "$INSTDIR\v8_context_snapshot.bin"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\vk_swiftshader.dll"
  Delete "$INSTDIR\vk_swiftshader_icd.json"
  Delete "$INSTDIR\vulkan-1.dll"
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\LICENSES.chromium.html"
!macroend

; Per-machine data isolation: the default data dir lives in each account's
; Local AppData and is created by the application on first run. The installer
; never creates a data dir under $INSTDIR and never grants write access to it.
; Per-machine scope follows the installer's mode ($MultiUser.InstallMode),
; not the install path: an AllUsers install into a custom directory is
; covered, a CurrentUser install is skipped whatever its path.
; A legacy shared $INSTDIR\data directory is kept (never deleted) and locked
; down with a protected DACL (SYSTEM full, Administrators full, Users
; read+execute, Owner Rights read+execute) via handle-based traversal.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $MultiUser.InstallMode == "AllUsers"
    ${If} ${FileExists} "$INSTDIR\data"
      Push "$INSTDIR\data"
      Call ZTermRestrictLegacyDataTree
      Pop $0
      ${If} $0 != 0
        MessageBox MB_OK|MB_ICONSTOP "Permissions on $INSTDIR\data could not be fully updated (error code $0).$\r$\n$\r$\nThe installation will abort." /SD IDOK
        Abort "could not restrict the ACL of $INSTDIR\data"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
