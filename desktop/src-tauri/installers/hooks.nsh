!define MUI_CUSTOMFUNCTION_ABORT CotalSetupAbort
!define COTAL_HOOK_DIR "${__FILEDIR__}"

Var CotalPrepared
Var CotalCopying
Var CotalCode
Var CotalMessage
Var CotalVersion
Var CotalSetupMutex
Var CotalFresh
Var CotalPhase
Var CotalUpdateMode
Var CotalPassiveMode
Var CotalSilenced
Var CotalCopyAttempt
Var CotalCopyRetry
Var CotalSkipped
Var CotalLastCheck
Var CotalNotOwner
Var CotalFinishRun

Function CotalSetupMessage
  ClearErrors
  FileOpen $0 "$LOCALAPPDATA\CotalSetup\message.txt" r
  IfErrors 0 +3
    StrCpy $CotalMessage "Setup could not verify background service safety. No update was authorized. Run cotal daemon start and retry setup."
    Return
  FileRead $0 $CotalMessage
  FileClose $0
FunctionEnd

Function CotalClearPhaseResult
  Delete "$LOCALAPPDATA\CotalSetup\result.json"
  Delete "$LOCALAPPDATA\CotalSetup\message.txt"
  Delete "$LOCALAPPDATA\CotalSetup\stopped-partway.txt"
FunctionEnd

Function CotalHelperExit
  ${If} $CotalCode != "0"
  ${AndIf} $CotalCode != "20"
  ${AndIf} $CotalCode != "21"
  ${AndIf} $CotalCode != "22"
  ${AndIf} $CotalCode != "23"
  ${AndIf} $CotalCode != "24"
  ${AndIf} $CotalCode != "25"
  ${AndIf} $CotalCode != "26"
    CreateDirectory "$LOCALAPPDATA\CotalSetup"
    FileOpen $0 "$LOCALAPPDATA\CotalSetup\result.json" w
    FileWrite $0 '{$\"schema$\":1,$\"outcome$\":$\"refused$\",$\"code$\":21,$\"message$\":$\"Setup helper did not complete. No success was confirmed. Run the installer again.$\",$\"activeAgents$\":0,$\"fromVersion$\":null,$\"toVersion$\":$\"$CotalVersion$\",$\"helperExit$\":$\"$CotalCode$\",$\"phase$\":$\"$CotalPhase$\"}'
    FileClose $0
    FileOpen $0 "$LOCALAPPDATA\CotalSetup\message.txt" w
    FileWrite $0 "Setup helper did not complete. No success was confirmed. Run the installer again.$\r$\n"
    FileClose $0
    StrCpy $CotalCode "21"
  ${EndIf}
FunctionEnd

; The mutex is created unowned. Close this setup's handle once its work is finished,
; before the reopened app reads the result. A competing setup keeps its own handle.
Function CotalCloseSetupMutex
  ${If} $CotalSetupMutex != 0
    System::Call 'kernel32::CloseHandle(p $CotalSetupMutex)'
    StrCpy $CotalSetupMutex 0
  ${EndIf}
FunctionEnd

; What the app is started with again, in $R0: the arguments it had, which the updater passes after /ARGS. `cotal update --self`
; starts the app with --update. Repeating that would begin another update, without end while setup refuses, so the app then
; starts as an ordinary background app, as it does on macOS. S== compares letter case too, as the app does.
Function CotalRelaunchArguments
  ${GetOptions} $CMDLINE "/ARGS" $R0
  ${If} $R0 S== "--update"
    StrCpy $R0 "--background"
  ${EndIf}
FunctionEnd

; In update mode with /R, every refusal relaunches $INSTDIR\cotal-desktop.exe: the old app before the copy or after setup went back
; to it (code 26), or the new app after another finish refusal.
Function CotalSetupRefused
  ${If} $CotalNotOwner <> 1
    Call CotalSetupMessage
  ${EndIf}
  DetailPrint "$CotalMessage"
  SetErrorLevel $CotalCode
  ${If} $CotalUpdateMode = 1
    ${GetOptions} $CMDLINE "/R" $0
    ${IfNot} ${Errors}
    ${AndIf} ${FileExists} "$INSTDIR\cotal-desktop.exe"
      Call CotalRelaunchArguments
      Call CotalCloseSetupMutex
      nsis_tauri_utils::RunAsUser "$INSTDIR\cotal-desktop.exe" "$R0"
    ${EndIf}
  ${ElseIfNot} ${Silent}
    MessageBox MB_ICONSTOP|MB_OK "$CotalMessage"
  ${EndIf}
  Quit
FunctionEnd

Function CotalSetupAbort
  ${If} $CotalPrepared = 1
  ${AndIf} $CotalCopying <> 1
    Call CotalClearPhaseResult
    StrCpy $CotalPhase "abort"
    nsExec::ExecToLog /TIMEOUT=360000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" abort "$INSTDIR" "$CotalVersion"'
    Pop $CotalCode
    Call CotalHelperExit
    ${If} $CotalCode != "0"
      Call CotalSetupMessage
      DetailPrint "$CotalMessage"
      SetErrorLevel $CotalCode
    ${EndIf}
    StrCpy $CotalPrepared 0
  ${EndIf}
FunctionEnd

Function .onInstFailed
  Call CotalSetupAbort
FunctionEnd

; Runs after the running-app check ended the app and before any file is replaced: everything that
; runs from this installation must be gone first, or the copy meets a file it cannot write.
Function CotalDrain
  ${If} $CotalPrepared = 1
    Call CotalClearPhaseResult
    StrCpy $CotalPhase "drain"
    DetailPrint "Waiting for Cotal to close before replacing its files."
    ; Drain's own worst case is 45 s of waiting and a census, then a rollback that can take as long as
    ; abort's, so it gets abort's bound: the helper is never killed in the middle of a rollback.
    nsExec::ExecToLog /TIMEOUT=360000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" drain "$INSTDIR" "$CotalVersion"'
    Pop $CotalCode
    Call CotalHelperExit
    ${If} $CotalCode != "0"
      ; drain restored the previous service when this run prepared it, or left the handover open after
      ; a recovery, so nothing is left for abort to do here.
      StrCpy $CotalPrepared 0
      Call CotalSetupRefused
    ${EndIf}
  ${EndIf}
  ; A file the copy cannot write must never wait on a dialog in passive or update mode. Silent mode
  ; answers the copy's error box itself: it skips the file and sets the error flag, which
  ; CotalCopied turns into a retry or a refusal, so a skipped file never counts as installed. Silence
  ; covers every pass of the copy, the app executable included, and ends only when all of it is written.
  StrCpy $CotalSilenced 0
  ${If} $CotalPassiveMode = 1
  ${OrIf} $CotalUpdateMode = 1
    ${IfNot} ${Silent}
      StrCpy $CotalSilenced 1
      SetSilent silent
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

; Before each pass of the copy: end this installation's app windows the person opened again since the
; running-app check (Start menu, a link, sign-in start). They hold the app executable, which is written
; last. The background service's launcher is never ended; neither is anything else.
Function CotalCloseReopenedApp
  ${If} $CotalPrepared = 1
    nsExec::ExecToLog /TIMEOUT=60000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" close-app "$INSTDIR" "$CotalVersion"'
    Pop $0
  ${EndIf}
  ClearErrors
FunctionEnd

; After the runtime pass and after the app executable: a file was skipped, or none was. A skipped file
; is retried by copying everything again, a few times with a pause, which covers a file another
; program holds for a moment. If one is still skipped, setup stops with code 25 and does not start the
; service on a mix of old and new files: the handover stays open, and the app, which is still the
; previous version because its executable is copied last, offers the same update again.
; $CotalLastCheck is 1 only after the app executable, the copy's last file, which is when silence ends.
Function CotalCopied
  Pop $CotalLastCheck
  ; Testing the error flag clears it, so it is read once.
  StrCpy $CotalCopyRetry 0
  StrCpy $CotalSkipped 0
  ${If} ${Errors}
    StrCpy $CotalSkipped 1
  ${EndIf}
  ${If} $CotalSkipped = 1
  ${AndIf} $CotalCopyAttempt < 5
    IntOp $CotalCopyAttempt $CotalCopyAttempt + 1
    DetailPrint "A file could not be replaced yet. Trying again ($CotalCopyAttempt of 5)."
    Sleep 3000
    StrCpy $CotalCopyRetry 1
    Return
  ${EndIf}
  ${If} $CotalSkipped = 1
    StrCpy $CotalPrepared 0
    CreateDirectory "$LOCALAPPDATA\CotalSetup"
    FileOpen $0 "$LOCALAPPDATA\CotalSetup\result.json" w
    FileWrite $0 '{$\"schema$\":1,$\"outcome$\":$\"refused$\",$\"code$\":25,$\"message$\":$\"Setup could not replace a file and stopped partway. Cotal opens so you can finish the update.$\",$\"activeAgents$\":0,$\"fromVersion$\":null,$\"toVersion$\":$\"$CotalVersion$\",$\"phase$\":$\"copy$\"}'
    FileClose $0
    FileOpen $0 "$LOCALAPPDATA\CotalSetup\message.txt" w
    FileWrite $0 "Setup could not replace a file and stopped partway. Cotal opens so you can finish the update.$\r$\n"
    FileClose $0
    StrCpy $CotalCode "25"
    ; Which files are still held, and by what, for this stop only: a plain record beside setup's result.
    nsExec::ExecToLog /TIMEOUT=60000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" held "$INSTDIR" "$CotalVersion"'
    Pop $0
    Call CotalStoppedPartway
  ${EndIf}
  ${If} $CotalLastCheck = 1
  ${AndIf} $CotalSilenced = 1
    SetSilent normal
    StrCpy $CotalSilenced 0
  ${EndIf}
FunctionEnd

; Code 25 leaves the background service off until the update is finished, so the app always opens to
; say so, even after an automatic update, which otherwise relaunches it hidden. A manual run that is
; not silent also says why the window closes.
Function CotalStoppedPartway
  Call CotalSetupMessage
  DetailPrint "$CotalMessage"
  SetErrorLevel 25
  Call CotalCloseSetupMutex
  ${If} ${FileExists} "$INSTDIR\cotal-desktop.exe"
    nsis_tauri_utils::RunAsUser "$INSTDIR\cotal-desktop.exe" ""
  ${EndIf}
  ${If} $CotalUpdateMode <> 1
  ${AndIf} $CotalSilenced <> 1
  ${AndIfNot} ${Silent}
    MessageBox MB_ICONSTOP|MB_OK "$CotalMessage"
  ${EndIf}
  Quit
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  StrCpy $CotalUpdateMode $UpdateMode
  StrCpy $CotalPassiveMode $PassiveMode
  StrCpy $CotalVersion "${VERSION}"
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\CotalDesktopSetup") p .r0 ?e'
  StrCpy $CotalSetupMutex $0
  Pop $1
  ; A setup that does not own the mutex writes, reads and clears neither common file: they belong to the setup that does.
  ${If} $CotalSetupMutex = 0
    StrCpy $CotalMessage "Cotal couldn't start setup. No files were replaced."
    StrCpy $CotalCode "21"
    StrCpy $CotalNotOwner 1
    Call CotalSetupRefused
  ${ElseIf} $1 = 183
    StrCpy $CotalMessage "Another Cotal setup is running. Wait for it to finish, then retry."
    StrCpy $CotalCode "21"
    StrCpy $CotalNotOwner 1
    Call CotalSetupRefused
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\cotal-desktop.exe"
  ${AndIfNot} ${FileExists} "$LOCALAPPDATA\CotalSetup\service-update.json"
  ${AndIfNot} ${FileExists} "$LOCALAPPDATA\Cotal\daemon\service-unit.json"
    StrCpy $CotalFresh 1
    Goto cotal_prepared
  ${EndIf}
  SetOutPath $PLUGINSDIR
  File /oname=service-update.mjs "${COTAL_HOOK_DIR}\service-update.mjs"
  File /oname=service-task.ps1 "${COTAL_HOOK_DIR}\service-task.ps1"
  File /oname=previous-version.mjs "${COTAL_HOOK_DIR}\previous-version.mjs"
  !if "${ARCH}" == "x64"
    File /oname=node.exe "${COTAL_HOOK_DIR}\..\binaries\node-x86_64-pc-windows-msvc.exe"
  !else
    !error "Review the installer service helper for this Windows architecture."
  !endif
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COTAL_SETUP_ROOT", t "$INSTDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COTAL_SETUP_VERSION", t "${VERSION}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COTAL_SETUP_UPDATE", t "$CotalUpdateMode")'
  Call CotalClearPhaseResult
  StrCpy $CotalPhase "recover"
  nsExec::ExecToStack /TIMEOUT=120000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\service-task.ps1" -Action recover'
  Pop $CotalCode
  Pop $CotalMessage
  Call CotalHelperExit
  ${If} $CotalCode != "0"
    StrCpy $CotalCode "21"
    Call CotalSetupRefused
  ${EndIf}
  ${If} $CotalMessage == "recover$\r$\n"
  ${OrIf} $CotalMessage == "recover$\n"
    StrCpy $CotalPrepared 1
  ${Else}
    cotal_prepare_retry:
    Call CotalClearPhaseResult
    StrCpy $CotalPhase "prepare"
    nsExec::ExecToLog /TIMEOUT=360000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" prepare "$INSTDIR" "${VERSION}"'
    Pop $CotalCode
    Call CotalHelperExit
    ${If} $CotalCode == "20"
    ${AndIfNot} ${Silent}
    ${AndIf} $CotalUpdateMode <> 1
      Call CotalSetupMessage
      MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$CotalMessage" IDRETRY cotal_prepare_retry
      SetErrorLevel 20
      Quit
    ${EndIf}
    ${If} $CotalCode != "0"
      Call CotalSetupRefused
    ${EndIf}
    StrCpy $CotalPrepared 1
  ${EndIf}
  cotal_prepared:
  SetOutPath $INSTDIR
!macroend

; The desktop shortcut is the template's: silent and passive installs create it, and the finish
; page's Create desktop shortcut box decides for everyone else.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $CotalFresh = 1
    CreateDirectory "$LOCALAPPDATA\CotalSetup"
    FileOpen $0 "$LOCALAPPDATA\CotalSetup\result.json" w
    FileWrite $0 '{$\"schema$\":1,$\"outcome$\":$\"updated$\",$\"code$\":0,$\"message$\":$\"Cotal is installed. No background service was installed.$\",$\"activeAgents$\":0,$\"fromVersion$\":null,$\"toVersion$\":$\"${VERSION}$\"}'
    FileClose $0
  ${Else}
    StrCpy $CotalFinishRun 0
    cotal_finish:
    IntOp $CotalFinishRun $CotalFinishRun + 1
    Call CotalClearPhaseResult
    StrCpy $CotalPhase "finish"
    ; The bar is full by now, and the last line on it is the template's about the folder's size. This step can take a minute.
    DetailPrint "Checking the new files and the background service."
    ; Where the new version doesn't come up, it can also take the time to go back to the one before. It is never ended in the middle of that.
    nsExec::ExecToLog /TIMEOUT=960000 '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\service-update.mjs" finish "$INSTDIR" "${VERSION}"'
    Pop $CotalCode
    ; The helper always leaves a result. Without one, something on this computer ended it partway, and its exit code can then be 0.
    ; The files are all in place and this step only checks and starts them, so it runs once more before setup gives up.
    ${IfNot} ${FileExists} "$LOCALAPPDATA\CotalSetup\result.json"
      ${If} $CotalFinishRun < 2
      ${AndIf} $CotalCode != "timeout"
        Goto cotal_finish
      ${EndIf}
      ${If} $CotalCode == "0"
        StrCpy $CotalCode "0 without a result"
      ${EndIf}
    ${EndIf}
    Call CotalHelperExit
    ${If} $CotalCode == "23"
      Call CotalSetupMessage
      DetailPrint "$CotalMessage"
      ${IfNot} ${Silent}
      ${AndIf} $CotalUpdateMode <> 1
        MessageBox MB_ICONINFORMATION|MB_OK "$CotalMessage"
      ${EndIf}
      SetErrorLevel 23
    ${ElseIf} $CotalCode != "0"
      Call CotalSetupRefused
    ${EndIf}
  ${EndIf}
  StrCpy $CotalPrepared 0
  ; The cotal command: this installation's bin folder goes last on the user's PATH, so a cotal that
  ; npm or the shell installer already put on PATH keeps running. An update finds it already there.
  nsExec::ExecToStack /TIMEOUT=60000 '"$INSTDIR\cotal-desktop.exe" --add-command-line'
  Pop $0
  Pop $1
  ${If} $0 != "0"
    DetailPrint "$1"
    ${IfNot} ${Silent}
    ${AndIf} $CotalUpdateMode <> 1
      MessageBox MB_ICONEXCLAMATION|MB_OK "Cotal is installed, but its cotal command could not be added to your PATH.$\r$\n$\r$\n$1"
    ${EndIf}
    SetErrorLevel 1
  ${EndIf}
!macroend

; Uninstalling removes the background service this installation registered, through the packaged
; runtime's own uninstall, before the program files go. An update (/UPDATE) keeps the service.
; A refusal stops the uninstall, so no task is left running a deleted program.
; Each refusal writes the step that refused and the one line its command printed to
; uninstall-message.txt, so a silent uninstall's code 21 says which step it was. A later uninstall
; that gets past all three steps removes the file, so it never outlives its cause.
; Takes the step name on the stack; $1 holds the command's line.
Function un.CotalUninstallRefused
  Exch $2
  Push $3
  CreateDirectory "$LOCALAPPDATA\CotalSetup"
  ClearErrors
  FileOpen $3 "$LOCALAPPDATA\CotalSetup\uninstall-message.txt" w
  ${IfNot} ${Errors}
    FileWrite $3 "$2: $1$\r$\n"
    FileClose $3
  ${EndIf}
  Pop $3
  Pop $2
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\cotal-desktop.exe"
    nsExec::ExecToStack /TIMEOUT=300000 '"$INSTDIR\cotal-desktop.exe" --remove-service'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "$1"
      Push "remove-service"
      Call un.CotalUninstallRefused
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "Cotal could not remove its background service, so nothing was uninstalled.$\r$\n$\r$\n$1"
      ${EndIf}
      SetErrorLevel 21
      Quit
    ${EndIf}
    ; With the service gone, end what still runs from here: the app and any status reader it started.
    ; Its own running-app check would end only the app, and a reader left holding node.exe keeps it.
    nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\cotal-desktop.exe" --close-app'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "$1"
      Push "close-app"
      Call un.CotalUninstallRefused
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "Cotal removed its background service but could not close its running programs, so its files were not removed.$\r$\n$\r$\n$1"
      ${EndIf}
      SetErrorLevel 21
      Quit
    ${EndIf}
    ; Take this installation's bin folder off the user's PATH, before the cotal command it holds goes.
    nsExec::ExecToStack /TIMEOUT=60000 '"$INSTDIR\cotal-desktop.exe" --remove-command-line'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "$1"
      Push "remove-command-line"
      Call un.CotalUninstallRefused
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "Cotal could not take its cotal command off your PATH, so its files were not removed.$\r$\n$\r$\n$1"
      ${EndIf}
      SetErrorLevel 21
      Quit
    ${EndIf}
    Delete "$LOCALAPPDATA\CotalSetup\uninstall-message.txt"
    ; What an update that was cut off left of the version before.
    RMDir /r "$INSTDIR\cotal-previous"
    Delete "$LOCALAPPDATA\CotalSetup\previous.json"
    Delete "$LOCALAPPDATA\CotalSetup\left-out.json"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\RunOnce" "!CotalSetup"
  ${EndIf}
!macroend
