# Trial, not for merge: the published setups with Microsoft Defender switched on, as on a person's computer. A hosted runner has it off.
param([Parameter(Mandatory)][string]$Folder, [Parameter(Mandatory)][string[]]$Versions)
$ErrorActionPreference = 'Continue'
$log = 'Microsoft-Windows-Windows Defender/Operational'
$began = Get-Date
function Say([string]$text) { Write-Host "PROBE $text" }
function Events([datetime]$since, [string]$title) {
  $found = @(Get-WinEvent -FilterHashtable @{ LogName = $log; Id = 1006, 1015, 1116, 1117, 1118, 1119; StartTime = $since } -ErrorAction SilentlyContinue | Sort-Object TimeCreated)
  Say "$title : $($found.Count) Defender events"
  foreach ($e in $found) {
    $lines = $e.Message -split "`r?`n" | Where-Object { $_ -match '^\s*(Name|ID|Severity|Category|Path|Detection Origin|Detection Type|Detection Source|Process Name|Action|Action Status|Error Code|Error description|Security intelligence Version|Engine Version)\s*:' } | ForEach-Object { $_.Trim() }
    Say "  $($e.TimeCreated.ToUniversalTime().ToString('HH:mm:ss.fff')) $($e.Id) | $($lines -join ' | ')"
  }
}
$exclusions = Get-MpPreference -ErrorAction Stop
Say "before: exclusions $($exclusions.ExclusionPath -join ';') real-time off=$($exclusions.DisableRealtimeMonitoring)"
if ($exclusions.ExclusionPath) { Remove-MpPreference -ExclusionPath $exclusions.ExclusionPath }
# The update restarts Defender, so what follows is asked again until it answers.
function Again([scriptblock]$ask) { foreach ($i in 1..20) { try { return (& $ask) } catch { Say "asked again: $($_.Exception.Message)"; Start-Sleep 6 } }; throw 'Defender does not answer' }
try { Update-MpSignature -ErrorAction Stop } catch { Say "signature update: $($_.Exception.Message)" }
Start-Sleep 10
Again { Set-MpPreference -ErrorAction Stop -DisableRealtimeMonitoring $false -DisableBehaviorMonitoring $false -DisableIOAVProtection $false -DisableScriptScanning $false -DisableBlockAtFirstSeen $false -DisableArchiveScanning $false -MAPSReporting Advanced -SubmitSamplesConsent NeverSend -PUAProtection Enabled }
Start-Sleep 15
$s = Again { Get-MpComputerStatus -ErrorAction Stop }
Say "Defender: mode $($s.AMRunningMode), real-time $($s.RealTimeProtectionEnabled), behaviour $($s.BehaviorMonitorEnabled), downloads $($s.IoavProtectionEnabled), intelligence $($s.AntivirusSignatureVersion) of $($s.AntivirusSignatureLastUpdated.ToUniversalTime().ToString('s')), engine $($s.AMEngineVersion), tamper $($s.IsTamperProtected)"
# The control: Defender answers here at all. The standard test text, put together only while this runs.
$control = Get-Date
$test = 'X5O!P%@AP[4\PZX54(P^)7CC)7}' + '$' + 'EICAR-STANDARD-ANTIVIRUS-' + 'TEST-FILE!' + '$H+H*'
try { [IO.File]::WriteAllText((Join-Path $env:TEMP 'control.txt'), $test) } catch { Say "control: $($_.Exception.Message)" }
Start-Sleep 10
Events $control 'control (one is expected)'
$scan = Get-ChildItem 'C:\ProgramData\Microsoft\Windows Defender\Platform\*\MpCmdRun.exe' -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName
if (!$scan) { $scan = "$env:ProgramFiles\Windows Defender\MpCmdRun.exe" }
foreach ($v in $Versions) {
  $file = Join-Path $Folder "Cotal_${v}_x64-setup.exe"
  $out = & $scan -Scan -ScanType 3 -File $file -DisableRemediation 2>&1 | Out-String
  Say "scan of the $v setup: exit $LASTEXITCODE $(($out -split "`r?`n" | Where-Object { $_ -match 'Threat|found|Resources|file' }) -join ' | ')"
}
$root = Join-Path $env:LOCALAPPDATA 'Cotal'; $state = Join-Path $env:LOCALAPPDATA 'CotalSetup'
$first = $true
foreach ($v in $Versions) {
  $at = Get-Date
  $arguments = if ($first) { @('/S') } else { @('/P', '/R', '/UPDATE') }
  $p = Start-Process (Join-Path $Folder "Cotal_${v}_x64-setup.exe") -ArgumentList $arguments -PassThru
  $null = $p.Handle
  $ended = $p.WaitForExit(420000)
  Say "setup $v $($arguments -join ' '): ended $ended, exit $($p.ExitCode), $([int]((Get-Date) - $at).TotalSeconds) s"
  Start-Sleep 5
  $package = Join-Path $root 'runtime\package.json'
  Say "  files: $(if (Test-Path $package) { (Get-Content -Raw $package | ConvertFrom-Json).version } else { 'none' })"
  Say "  result.json: $(if (Test-Path "$state\result.json") { (Get-Content -Raw "$state\result.json").Trim() } else { 'none' })"
  Say "  message.txt: $(if (Test-Path "$state\message.txt") { (Get-Content -Raw "$state\message.txt").Trim() } else { 'none' })"
  Say "  handover left open: $(Test-Path "$state\service-update.json")"
  if (Test-Path "$state\helper.log") { Get-Content "$state\helper.log" | Where-Object { $_ -match '"mode"' } | Select-Object -Last 5 | ForEach-Object { Say "  helper $_" } }
  Events $at "setup $v"
  if ($first) {
    $first = $false
    $env:DO_NOT_TRACK = '1'
    $answer = & (Join-Path $root 'node.exe') (Join-Path $root 'runtime\dist\cotal.js') daemon install --json 2>&1 | Out-String
    Say "  background service: exit $LASTEXITCODE"
    Start-Sleep 10
  }
  Get-Process cotal-desktop -ErrorAction SilentlyContinue | ForEach-Object { Say "  app process $($_.Id) runs since $($_.StartTime.ToUniversalTime().ToString('HH:mm:ss'))" }
}
Events $began 'the whole trial'
Get-MpThreat | ForEach-Object { Say "threat $($_.ThreatID) $($_.ThreatName)" }
Get-MpThreatDetection | ForEach-Object { Say "detection $($_.InitialDetectionTime.ToUniversalTime().ToString('HH:mm:ss')) $($_.ThreatID) by $($_.ProcessName): $($_.Resources -join ' ; ')" }
exit 0
