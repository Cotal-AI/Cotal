# Trial, not for merge: an update whose last helper is ended from outside, as Microsoft Defender did on a test computer.
# -Times says how often it is ended; -Code is the exit code the ended program gets.
param([Parameter(Mandatory)][string]$First, [Parameter(Mandatory)][string]$Next, [int]$Code = 0, [int]$Times = 1)
$ErrorActionPreference = 'Stop'
function Say([string]$text) { Write-Host "PROBE $text" }
$root = Join-Path $env:LOCALAPPDATA 'Cotal'; $state = Join-Path $env:LOCALAPPDATA 'CotalSetup'; $marks = Join-Path $env:RUNNER_TEMP 'ended.txt'
$env:DO_NOT_TRACK = '1'
$p = Start-Process $First -ArgumentList '/S' -PassThru; $null = $p.Handle
if (!$p.WaitForExit(420000)) { throw 'the first setup did not end' }
$null = & "$root\node.exe" "$root\runtime\dist\cotal.js" daemon install --json 2>&1
Say "first setup exit $($p.ExitCode), service install exit $LASTEXITCODE, version $((Get-Content -Raw "$root\runtime\package.json" | ConvertFrom-Json).version)"
Start-Sleep 15
$job = Start-ThreadJob -ArgumentList $Code, $Times, $marks {
  param($code, $times, $marks)
  Add-Type @'
using System; using System.Runtime.InteropServices;
public static class End {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@
  $done = @{}
  $until = (Get-Date).AddMinutes(8)
  while ($done.Count -lt $times -and (Get-Date) -lt $until) {
    foreach ($row in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'")) {
      if ($done[$row.ProcessId] -or $row.ExecutablePath -notmatch '\\ns[^\\]*\.tmp\\node\.exe$' -or $row.CommandLine -notmatch 'service-update\.mjs"? finish ') { continue }
      Start-Sleep -Milliseconds 1200
      $h = [End]::OpenProcess(1, $false, $row.ProcessId); $ok = $h -ne [IntPtr]::Zero -and [End]::TerminateProcess($h, $code); $null = [End]::CloseHandle($h)
      $done[$row.ProcessId] = $true
      Add-Content $marks "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss.fff')) ended helper $($row.ProcessId) with code ${code}: $ok"
    }
    Start-Sleep -Milliseconds 100
  }
}
$at = Get-Date
$p = Start-Process $Next -ArgumentList '/P', '/R', '/UPDATE' -PassThru; $null = $p.Handle
$ended = $p.WaitForExit(600000)
Say "update: ended $ended, exit $($p.ExitCode), $([int]((Get-Date) - $at).TotalSeconds) s"
Start-Sleep 20
if (Test-Path $marks) { Get-Content $marks | ForEach-Object { Say "  $_" } } else { Say '  no helper was ended' }
Say "  files: $((Get-Content -Raw "$root\runtime\package.json" | ConvertFrom-Json).version)"
foreach ($f in 'result.json', 'message.txt', 'service-update.json') { Say "  ${f}: $(if (Test-Path "$state\$f") { (Get-Content -Raw "$state\$f").Trim() } else { 'none' })" }
Get-Content "$state\helper.log" | Where-Object { $_ -match '"mode"' } | Select-Object -Last 5 | ForEach-Object { Say "  helper $_" }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$task = Get-ScheduledTask -TaskName "cotal-daemon-$sid" -ErrorAction SilentlyContinue
Say "  service task: $($task.State)"
Get-Process cotal-desktop -ErrorAction SilentlyContinue | ForEach-Object { Say "  app process $($_.Id), window '$($_.MainWindowTitle)'" }
$null = $job | Stop-Job
exit 0
