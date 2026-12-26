; ZTerm copy of the tauri-bundler NSIS language file (SimpChinese).
; Source: tauri-bundler 2.9.4 languages/SimpChinese.nsh, embedded in
; @tauri-apps/cli 2.11.4. dontUninstall and olderOrUnknownVersionInstalled
; are reworded to present installing over an existing version as an in-place
; upgrade that keeps user data (issue #20), and deleteAppData clarifies
; current-account scope (excluding custom data directories). Re-sync with
; upstream when upgrading the CLI.
; Length budget: the reinstall page shows these in a fixed 24u label
; (~2 full CJK lines; installer.nsi NSD_CreateLabel 0 0 100% 24u). The
; first rewording overflowed it and clipped the last line's bottoms —
; keep the text at or under the upstream length.
LangString addOrReinstall ${LANG_SIMPCHINESE} "添加/重新安装组件"
LangString alreadyInstalled ${LANG_SIMPCHINESE} "已安装"
LangString alreadyInstalledLong ${LANG_SIMPCHINESE} "${PRODUCTNAME} ${VERSION} 已经安装了。选择你想要执行的操作后点击下一步以继续。"
LangString appRunning ${LANG_SIMPCHINESE} "{{product_name}} 正在运行！请关闭后再试。"
LangString appRunningOkKill ${LANG_SIMPCHINESE} "{{product_name}} 正在运行！$\n点击确定以终止运行。"
LangString chooseMaintenanceOption ${LANG_SIMPCHINESE} "选择要执行的维护操作。"
LangString choowHowToInstall ${LANG_SIMPCHINESE} "选择你想要安装 ${PRODUCTNAME} 的方式。"
LangString createDesktop ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString dontUninstall ${LANG_SIMPCHINESE} "直接升级（无需先卸载，保留设置和数据）"
LangString dontUninstallDowngrade ${LANG_SIMPCHINESE} "请勿卸载（此安装程序禁止未卸载就进行版本降级的操作）"
LangString failedToKillApp ${LANG_SIMPCHINESE} "无法终止 {{product_name}}。请关闭后再试。"
LangString installingWebview2 ${LANG_SIMPCHINESE} "正在安装 WebView2..."
LangString newerVersionInstalled ${LANG_SIMPCHINESE} "有一个更新版本的 ${PRODUCTNAME} 已经安装了！不推荐你安装旧的版本。如果你真的想要安装这个旧的版本，推荐先卸载当前版本。选择你想要执行的操作后点击下一步以继续。"
LangString older ${LANG_SIMPCHINESE} "旧的"
LangString olderOrUnknownVersionInstalled ${LANG_SIMPCHINESE} "系统中已存在版本为 $R4 的 ${PRODUCTNAME}。本次安装为原地升级，设置和数据都会保留。选择操作后点击下一步以继续。"
LangString silentDowngrades ${LANG_SIMPCHINESE} "降级操作在此安装程序上已禁用，无法进行安静安装，请使用图形操作界面。$\n"
LangString unableToUninstall ${LANG_SIMPCHINESE} "无法卸载！"
LangString uninstallApp ${LANG_SIMPCHINESE} "卸载 ${PRODUCTNAME}"
LangString uninstallBeforeInstalling ${LANG_SIMPCHINESE} "安装前卸载"
LangString unknown ${LANG_SIMPCHINESE} "未知"
LangString webview2AbortError ${LANG_SIMPCHINESE} "无法安装 WebView2！没有它，此应用就无法运行。尝试重启安装程序。"
LangString webview2DownloadError ${LANG_SIMPCHINESE} "错误：无法下载 WebView2 - $0"
LangString webview2DownloadSuccess ${LANG_SIMPCHINESE} "WebView2 引导程序下载成功"
LangString webview2Downloading ${LANG_SIMPCHINESE} "正在下载 WebView2 引导程序..."
LangString webview2InstallError ${LANG_SIMPCHINESE} "错误：安装 WebView2 时失败，错误代码：$1"
LangString webview2InstallSuccess ${LANG_SIMPCHINESE} "成功安装 WebView2"
LangString deleteAppData ${LANG_SIMPCHINESE} "删除当前账户的应用数据（自定义数据目录除外）"
LangString waitingForAppExit ${LANG_SIMPCHINESE} "正在等待 $INSTDIR 中的 ${PRODUCTNAME} 退出..."
LangString targetAppRunning ${LANG_SIMPCHINESE} "$INSTDIR 中的 ${PRODUCTNAME} 仍在运行。请关闭后再试。"
LangString targetAppRunningRetry ${LANG_SIMPCHINESE} "以下目录中的 ${PRODUCTNAME} 仍在运行：$\n$INSTDIR$\n$\n请关闭该安装目录的所有窗口后点击“重试”继续，或点击“取消”中止操作。"
LangString targetAppRunningAbort ${LANG_SIMPCHINESE} "$INSTDIR 中的 ${PRODUCTNAME} 仍在运行，操作已中止。"
