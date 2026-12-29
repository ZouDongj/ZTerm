; ZTerm copy of the tauri-bundler NSIS language file (English).
; Source: tauri-bundler 2.9.4 languages/English.nsh, embedded in
; @tauri-apps/cli 2.11.4. dontUninstall and olderOrUnknownVersionInstalled
; are reworded to present installing over an existing version as an in-place
; upgrade that keeps user data (issue #20), and deleteAppData clarifies
; current-account scope (excluding custom data directories). Re-sync with
; upstream when upgrading the CLI.
; Length budget: the reinstall page shows these in a fixed 24u label
; (installer.nsi NSD_CreateLabel 0 0 100% 24u) — keep the text at or
; under the upstream length or the last line clips.
LangString addOrReinstall ${LANG_ENGLISH} "Add/Reinstall components"
LangString alreadyInstalled ${LANG_ENGLISH} "Already Installed"
LangString alreadyInstalledLong ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} is already installed. Select the operation you want to perform and click Next to continue."
LangString appRunning ${LANG_ENGLISH} "{{product_name}} is running! Please close it first then try again."
LangString appRunningOkKill ${LANG_ENGLISH} "{{product_name}} is running!$\nClick OK to kill it"
LangString chooseMaintenanceOption ${LANG_ENGLISH} "Choose the maintenance option to perform."
LangString choowHowToInstall ${LANG_ENGLISH} "Choose how you want to install ${PRODUCTNAME}."
LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"
LangString dontUninstall ${LANG_ENGLISH} "Upgrade in place (no need to uninstall; settings and data are kept)"
LangString dontUninstallDowngrade ${LANG_ENGLISH} "Do not uninstall (Downgrading without uninstall is disabled for this installer)"
LangString failedToKillApp ${LANG_ENGLISH} "Failed to kill {{product_name}}. Please close it first then try again"
LangString installingWebview2 ${LANG_ENGLISH} "Installing WebView2..."
LangString newerVersionInstalled ${LANG_ENGLISH} "A newer version of ${PRODUCTNAME} is already installed! It is not recommended that you install an older version. If you really want to install this older version, it's better to uninstall the current version first. Select the operation you want to perform and click Next to continue."
LangString older ${LANG_ENGLISH} "older"
LangString olderOrUnknownVersionInstalled ${LANG_ENGLISH} "An $R4 version of ${PRODUCTNAME} is installed. This in-place upgrade keeps your settings and data. Select an operation and click Next."
LangString silentDowngrades ${LANG_ENGLISH} "Downgrades are disabled for this installer, can't proceed with the silent installer, please use the graphical interface installer instead.$\n"
LangString unableToUninstall ${LANG_ENGLISH} "Unable to uninstall!"
LangString uninstallApp ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"
LangString uninstallBeforeInstalling ${LANG_ENGLISH} "Uninstall before installing"
LangString unknown ${LANG_ENGLISH} "unknown"
LangString webview2AbortError ${LANG_ENGLISH} "Failed to install WebView2! The app can't run without it. Try restarting the installer."
LangString webview2DownloadError ${LANG_ENGLISH} "Error: Downloading WebView2 Failed - $0"
LangString webview2DownloadSuccess ${LANG_ENGLISH} "WebView2 bootstrapper downloaded successfully"
LangString webview2Downloading ${LANG_ENGLISH} "Downloading WebView2 bootstrapper..."
LangString webview2InstallError ${LANG_ENGLISH} "Error: Installing WebView2 failed with exit code $1"
LangString webview2InstallSuccess ${LANG_ENGLISH} "WebView2 installed successfully"
LangString deleteAppData ${LANG_ENGLISH} "Delete current account app data (custom data directory excluded)"
LangString waitingForAppExit ${LANG_ENGLISH} "Waiting for ${PRODUCTNAME} in $INSTDIR to close..."
LangString targetAppRunning ${LANG_ENGLISH} "${PRODUCTNAME} in $INSTDIR is still running. Please close it and try again."
LangString targetAppRunningPrompt ${LANG_ENGLISH} "${PRODUCTNAME} is still running in:$\n$INSTDIR$\n$\nClick Yes to close ${PRODUCTNAME} in this folder and continue.$\nClick No to recheck after you close it manually.$\nClick Cancel to abort."
LangString targetAppForceCloseConfirm ${LANG_ENGLISH} "${PRODUCTNAME} in $INSTDIR did not exit in time (it may have an active transfer, a confirmation dialog, or an unresponsive window).$\n$\nForce-terminating ${PRODUCTNAME} processes running from $INSTDIR may lose unsaved session state.$\n$\nClick Yes to force-terminate them now, or No to return to the previous prompt."
LangString targetAppTerminateFailed ${LANG_ENGLISH} "Could not close or unlock ${PRODUCTNAME} in $INSTDIR (it may be held by another program, running in another user session, or running under a higher-privilege account). Please close any program using that folder manually and try again."
LangString targetAppRunningAbort ${LANG_ENGLISH} "${PRODUCTNAME} in $INSTDIR is still running; operation aborted."
