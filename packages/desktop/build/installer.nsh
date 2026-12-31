; OpenKnowledge NSIS customizations (wired via nsis.include in
; electron-builder.yml).
;
;   1. CLI-on-PATH (D10): append "$INSTDIR\resources\cli\bin" (openknowledge,
;      openknowledge.cmd and openknowledge.ps1) to the USER Path (HKCU\Environment) at
;      install, remove it at uninstall. Idempotent — silent update
;      re-installs run customInstall again and must not accumulate
;      duplicates. WM_SETTINGCHANGE broadcast so new shells pick it up
;      without relogin (cmd.exe sessions already open won't).
;
;   2. openknowledge:// protocol (D2/Q8): HKCU\Software\Classes keys.
;      electron-builder's `protocols` config is macOS-Info.plist-only, so
;      NSIS writes the registry shape here; the app also self-heals it at
;      startup via app.setAsDefaultProtocolClient (reclaim posture), so
;      these keys mainly cover the installed-but-never-launched window.
;
; PATH surgery notes: comparisons are done against "<Path>;" with a
; "<dir>;" needle so the final un-terminated entry still matches. The
; StrFunc.nsh ${StrStr}/${UnStrStr} pair ships with NSIS 3 (bundled by
; electron-builder). Case-sensitive match is acceptable — the only writer
; of this exact dir string is this installer, so the dedup check only has
; to recognize its own prior writes.

ManifestDPIAware true

!include "StrFunc.nsh"
; StrFunc.nsh requires one-time declaration before use in each context —
; but electron-builder compiles this script twice (a BUILD_UNINSTALLER
; pass that emits only the uninstaller, then the installer pass), and a
; StrFunc helper declared in a pass that never references it trips
; makensis "warning 6010: function not referenced", which electron-builder
; promotes to an error. Declare each helper only in the pass that uses it.
!ifdef BUILD_UNINSTALLER
  ${UnStrStr}
!else
  ${StrStr}
!endif

!define OK_CLI_BIN_SUFFIX "resources\cli\bin"

!include "getProcessInfo.nsh"
Var pid
Var setupPid
Var reopenApp
!ifndef BUILD_UNINSTALLER
  Var heldApp

  !macro holdApp
    ${if} $heldApp == ""
      StrCpy $heldApp 0
      FileOpen $5 "$PLUGINSDIR\same-drive" w
      FileClose $5
      System::Call 'kernel32::MoveFileExW(w "$PLUGINSDIR\same-drive", w "$INSTDIR\same-drive", i 1) i.r5'
      ${if} $5 != 0
        Delete "$INSTDIR\same-drive"
        StrCpy $heldApp -1
      ${endIf}
    ${endIf}
    ${For} $R5 1 10
      ${if} $heldApp >= 0
        ${Break}
      ${endIf}
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x80000000, i 4, p 0, i 3, i 0, p 0) p.s'
      Pop $heldApp
      Sleep 100
    ${Next}
  !macroend

  !macro releaseApp
    ${if} $heldApp > 0
      System::Call 'kernel32::CloseHandle(p $heldApp)'
      StrCpy $heldApp -1
    ${endIf}
  !macroend

  ; UPSTREAM(electron-builder@26.16.1): replaces the result check of handleUninstallResult (installUtil.nsh)
  !macro customUnInstallCheck
    ${if} ${errors}
      StrCpy $R0 0
    ${endIf}
    !insertmacro releaseApp
    ${if} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      SetErrorLevel 2
      Quit
    ${endIf}
  !macroend
!endif

!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro IS_POWERSHELL_AVAILABLE
  ${if} $IsPowerShellAvailable == 0
    StrCpy $R2 "$INSTDIR"
    System::Call 'kernel32::SetEnvironmentVariableW(w "OK_NSIS_INSTALL_DIR", w R2) i.r0'
  ${else}
    StrCpy $0 0
  ${endIf}
  ${if} $0 == 0
    !insertmacro _CHECK_APP_RUNNING
  ${else}
    ${GetProcessInfo} 0 $pid $1 $2 $3 $4
    !ifdef BUILD_UNINSTALLER
      StrCpy $setupPid $1
    !else
      StrCpy $setupPid $pid
    !endif
    System::Call 'kernel32::CreateEventW(p 0, i 1, i 0, w "Local\${APP_GUID}-reopen-$setupPid") p.s'
    Pop $reopenApp
    ${if} $3 != "${APP_EXECUTABLE_FILENAME}"
      StrCpy $R3 `$$ErrorActionPreference = 'Stop'; $$root = $$env:OK_NSIS_INSTALL_DIR.TrimEnd('\') + '\'; $$apps = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ProcessId -ne $pid -and $$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$root, [StringComparison]::OrdinalIgnoreCase) })`
      ${if} ${isUpdated}
        Sleep 300
      ${endIf}
      StrCpy $R1 0
      ${Do}
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$R3; if ($$apps.Count -gt 0) { exit 2 }; exit 0"`
        Pop $R0
        ${if} $R0 != 2
          !ifndef BUILD_UNINSTALLER
            ${if} $heldApp <= 0
              !insertmacro holdApp
              ${if} $heldApp > 0
                ${Continue}
              ${endIf}
            ${endIf}
          !endif
          ${ExitDo}
        ${endIf}
        ${if} $R1 > 2
          !ifndef BUILD_UNINSTALLER
            !insertmacro releaseApp
          !endif
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
          Quit
          StrCpy $R1 0
          ${Continue}
        ${endIf}
        ${if} $R1 == 0
          ${if} ${isUpdated}
            Sleep 1000
          ${else}
            !ifndef BUILD_UNINSTALLER
              !insertmacro releaseApp
            !endif
            MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
            Quit
          ${endIf}
          DetailPrint "$(appClosing)"
          StrCpy $R4 ""
        ${else}
          !ifndef BUILD_UNINSTALLER
            !insertmacro holdApp
          !endif
          Sleep 1000
          StrCpy $R4 "-Force"
        ${endIf}
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$R3; $$apps | ForEach-Object { $$app = Get-Process -Id $$_.ProcessId -ErrorAction SilentlyContinue; if ($$app -and $$app.Handle -and [Math]::Abs(($$app.StartTime - $$_.CreationDate).Ticks) -lt 10000000) { if ($$_.Path -eq ($$root + '${APP_EXECUTABLE_FILENAME}') -and $$_.CommandLine -and $$_.CommandLine.Trim().Trim([char]34) -eq $$_.Path -and $$_.ProcessId -ne (Get-CimInstance Win32_Process -Filter 'ProcessId=$setupPid' -ErrorAction SilentlyContinue).ParentProcessId) { $$reopen = $$true }; Stop-Process -InputObject $$app $R4 -PassThru -ErrorAction SilentlyContinue } } | Wait-Process -Timeout 20 -ErrorAction SilentlyContinue; if ($$reopen) { exit 3 }"`
        Pop $R0
        ${if} $R0 == 3
          System::Call 'kernel32::SetEvent(p $reopenApp)'
        ${endIf}
        IntOp $R1 $R1 + 1
        Sleep 300
      ${Loop}
    ${endIf}
    System::Call 'kernel32::SetEnvironmentVariableW(w "OK_NSIS_INSTALL_DIR", p 0)'
  ${endIf}
  ${endIf}
!macroend

!include "Win\COM.nsh"

!macro repairMovedShortcut link
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ".r2"
  ${if} $2 == 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1).r2'
    ${if} $2 == 0
      StrCpy $5 "${link}"
      ${IPersistFile::Load} $1 '(r5,0).r2'
      ${if} $2 == 0
        ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,4).r2'
      ${endIf}
      ${if} $2 == 0
        System::Call 'shlwapi::PathMatchSpecW(w r3, w "*\ns*.tmp\old-install\${APP_EXECUTABLE_FILENAME}") i.r2'
        ${if} $2 <> 0
          ${IShellLink::GetWorkingDirectory} $0 '(.r3,${NSIS_MAX_STRLEN}).r2'
          System::Call 'shlwapi::PathMatchSpecW(w r3, w "*\ns*.tmp\old-install") i.r2'
          ${if} $2 <> 0
            ${IShellLink::SetWorkingDirectory} $0 '("$INSTDIR").r2'
          ${endIf}
          ${IShellLink::SetPath} $0 '("$appExe").r2'
          ${if} $2 == 0
            ${For} $4 1 10
              ${IPersistFile::Save} $1 '(r5,1).r2'
              ${if} $2 == 0
                ${Break}
              ${endIf}
              Sleep 200
            ${Next}
            ${if} $2 != 0
            ${andIf} $5 == $launchLink
              StrCpy $launchLink "$appExe"
            ${endIf}
          ${endIf}
        ${endIf}
      ${endIf}
      ${IUnknown::Release} $1 ""
    ${endIf}
    ${IUnknown::Release} $0 ""
  ${endIf}
!macroend

!macro customInstall
  !insertmacro repairMovedShortcut "$newStartMenuLink"
  !insertmacro repairMovedShortcut "$newDesktopLink"
  !insertmacro repairMovedShortcut "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"

  ; ---- drop the differential-update seed copy (~250 MB, inert) ----
  ; app-builder-lib's installer template copies this installer to
  ; $LOCALAPPDATA\<updaterCacheDirName>\installer.exe on every install
  ; (templates/nsis/include/installer.nsh, inside installApplicationFiles,
  ; which runs BEFORE customInstall) solely as the base a *differential*
  ; update would patch against. This build ships differentialPackage: false
  ; (mandatory for useZip — see electron-builder.yml), so the copy can never
  ; be consumed; delete it right after it lands. KEEP IN LOCK-STEP: if
  ; differentialPackage is ever re-enabled, this Delete must go.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"

  ; ---- user PATH append (idempotent) ----
  ReadRegStr $0 HKCU "Environment" "Path"
  ; Normalize a pre-existing trailing ";" so the append below never writes
  ; a double ";" (an empty PATH segment). Empty $0 falls through untouched.
  StrCpy $3 $0 1 -1
  StrCmp $3 ";" 0 +2
    StrCpy $0 $0 -1
  StrCpy $1 "$INSTDIR\${OK_CLI_BIN_SUFFIX}"
  ${StrStr} $2 ";$0;" ";$1;"
  StrCmp $2 "" 0 +5
    StrCmp $0 "" 0 +3
      WriteRegExpandStr HKCU "Environment" "Path" "$1"
      Goto +2
    WriteRegExpandStr HKCU "Environment" "Path" "$0;$1"
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000

  ; ---- openknowledge:// protocol (per-user, no elevation) ----
  WriteRegStr HKCU "Software\Classes\openknowledge" "" "URL:OpenKnowledge"
  WriteRegStr HKCU "Software\Classes\openknowledge" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\openknowledge\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\openknowledge\shell" "" "open"
  WriteRegStr HKCU "Software\Classes\openknowledge\shell\open" "" "Open with ${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\Classes\openknowledge\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'

  ${if} ${isUpdated}
  ${andIf} ${Silent}
  ${andIfNot} ${isForceRun}
    ReadEnvStr $0 "OK_UPDATE_RESUME_TRAY"
    ReadEnvStr $2 "OK_UPDATE_OPEN_APP"
    System::Call 'kernel32::WaitForSingleObject(p $reopenApp, i 0) i.r1'
    ${if} $1 == 0
    ${orIf} $2 == "${VERSION}"
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "--updated"
    ${elseIf} $0 == "${VERSION}"
      System::Call 'kernel32::SetEnvironmentVariableW(w "OK_UPDATE_RESUME_TRAY", p 0)'
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "--background"
    ${endIf}
  ${endIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; ---- user PATH removal ----
    ; Remove "<dir>;" from "<Path>;" then strip the trailing ";" we added
    ; for the match. Handles first / middle / last / only-entry positions
    ; in one shape. If the entry is absent (user hand-edited), leave Path
    ; untouched.
    ReadRegStr $0 HKCU "Environment" "Path"
    StrCpy $1 "$INSTDIR\${OK_CLI_BIN_SUFFIX}"
    ${UnStrStr} $2 ";$0;" ";$1;"
    StrCmp $2 "" un_path_done
      StrLen $3 ";$0;"
      StrLen $4 $2
      IntOp $5 $3 - $4          ; chars before our entry
      StrCpy $6 "$0;" $5        ; prefix (everything before "<dir>;")
      StrLen $7 ";$1;"
      StrCpy $8 $2 "" $7
      StrCpy $9 "$6$8"          ; recombined, still ";"-terminated unless empty
      ; strip one trailing ";" if present
      StrCpy $3 $9 1 -1
      StrCmp $3 ";" 0 +2
        StrCpy $9 $9 -1
      WriteRegExpandStr HKCU "Environment" "Path" $9
      SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
  un_path_done:

    ; ---- openknowledge:// protocol keys ----
    ; Only drop the class if it still points at this install — a later
    ; reinstall elsewhere (or another channel) may own it now.
    ReadRegStr $0 HKCU "Software\Classes\openknowledge\shell\open\command" ""
    StrCmp $0 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"' 0 +2
      DeleteRegKey HKCU "Software\Classes\openknowledge"

    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
    ${UnStrStr} $1 "$0" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCmp $1 "" +2
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
  ${endIf}
!macroend
