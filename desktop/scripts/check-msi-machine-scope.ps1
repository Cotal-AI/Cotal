param([Parameter(Mandatory)][string]$Msi)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires a disposable GitHub-hosted Windows runner.' }
$env:DO_NOT_TRACK = '1'
$env:COTAL_TELEMETRY = 'off'
$out = New-Item -ItemType Directory -Force (Join-Path $env:RUNNER_TEMP 'msi-machine-scope')
git rev-parse HEAD | Set-Content (Join-Path $out.FullName 'head.txt')
'Probe did not reach a verdict; see the job log and MSI logs.' | Set-Content (Join-Path $out.FullName 'verdict.txt')
$msi = (Resolve-Path -LiteralPath $Msi).Path
$bin = Join-Path $env:ProgramFiles 'Cotal\bin'
$command = Join-Path $bin 'cotal.cmd'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
function Has-LoginEntry {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
  if (!$key) { return $false }
  try { return $key.GetValueNames() -contains 'Cotal' }
  finally { $key.Dispose() }
}
if ((Test-Path $command) -or (Has-LoginEntry)) { throw 'Requires a clean runner.' }
$username = "CotalMsi$($PID)"
$password = "A1!$([guid]::NewGuid().ToString('N'))"
$account = "$env:COMPUTERNAME\$username"
$probe = New-Item -ItemType Directory (Join-Path $env:PUBLIC $username)
$task = $username
$installed = $false
function Invoke-Msi($operation, $log) {
  $p = Start-Process msiexec.exe -ArgumentList "$operation `"$msi`" /qn /norestart /l*v `"$out\$log`"" -Wait -PassThru
  if ($p.ExitCode -notin @(0,3010)) { throw "MSI $operation exited $($p.ExitCode)." }
}
function Has-Bin($path) { return @($path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $bin }).Count -gt 0 }
try {
  $user = New-LocalUser -Name $username -Password (ConvertTo-SecureString $password -AsPlainText -Force)
  Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $user
  & icacls.exe $probe.FullName /grant "${account}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE) { throw 'Could not grant the fixture user access to its scratch directory.' }
  Copy-Item $msi (Join-Path $probe.FullName 'Cotal.msi')
  @'
$ErrorActionPreference = 'Stop'
$env:DO_NOT_TRACK = '1'
$env:COTAL_TELEMETRY = 'off'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$found = Get-Command cotal.cmd -ErrorAction SilentlyContinue
$direct = Test-Path (Join-Path $env:ProgramFiles 'Cotal\bin\cotal.cmd')
$version = if ($found) { & $found.Source --version }
$p = Start-Process msiexec.exe -ArgumentList "/x `"$PSScriptRoot\Cotal.msi`" /qn /norestart /l*v `"$PSScriptRoot\uninstall.log`"" -Wait -PassThru
@{ sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; command = $found.Source; direct = $direct; version = $version; uninstall = $p.ExitCode } | ConvertTo-Json | Set-Content "$PSScriptRoot\result.tmp"
Move-Item "$PSScriptRoot\result.tmp" "$PSScriptRoot\result.json"
'@ | Set-Content (Join-Path $probe.FullName 'probe.ps1')
  Invoke-Msi '/i' 'install.log'
  $installed = $true
  if (!(Test-Path $command)) { throw 'MSI did not install the packaged launcher.' }
  $firstPath = Has-Bin ([Environment]::GetEnvironmentVariable('Path', 'User'))
  # Stand in for the first user's opt-in to launch the installed application at login.
  Set-ItemProperty $runKey Cotal "`"$(Join-Path $env:ProgramFiles 'Cotal\cotal-desktop.exe')`""
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$($probe.FullName)\probe.ps1`""
  Register-ScheduledTask -TaskName $task -User $account -Password $password -RunLevel Highest -Action $action | Out-Null
  Start-ScheduledTask -TaskName $task
  $deadline = (Get-Date).AddMinutes(4)
  $resultPath = Join-Path $probe.FullName 'result.json'
  while (!(Test-Path $resultPath) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
  Copy-Item (Join-Path $probe.FullName 'uninstall.log') $out -ErrorAction SilentlyContinue
  if (!(Test-Path $resultPath)) { Get-ScheduledTaskInfo -TaskName $task | Out-File "$out\task.txt"; throw 'Second-user probe did not finish.' }
  $result = Get-Content $resultPath -Raw | ConvertFrom-Json
  if ($result.sid -ne $user.SID.Value -or !$result.direct -or $result.uninstall -notin @(0,3010) -or (Test-Path $command)) { throw 'Cross-user control failed: check SID, packaged launcher and uninstall result.' }
  $installed = $false
  $result | Add-Member -NotePropertyName firstUserPathAfterInstall -NotePropertyValue $firstPath
  $result | Add-Member -NotePropertyName firstUserPathAfterUninstall -NotePropertyValue (Has-Bin ([Environment]::GetEnvironmentVariable('Path', 'User')))
  $result | Add-Member -NotePropertyName firstUserLoginAfterUninstall -NotePropertyValue (Has-LoginEntry)
  $result | ConvertTo-Json | Tee-Object -FilePath "$out\result.json"
  if ($result.command -ine $command -or $result.version -notmatch '^cotal-ai ' -or $result.firstUserPathAfterUninstall -or $result.firstUserLoginAfterUninstall) {
    'FAIL: MSI machine-scope regression' | Tee-Object -FilePath (Join-Path $out.FullName 'verdict.txt')
    throw 'MSI machine-scope regression: second user could not run cotal, or first-user entries survived uninstall.'
  }
  'PASS: second user can run cotal and cross-user uninstall leaves no stale entries' | Tee-Object -FilePath (Join-Path $out.FullName 'verdict.txt')
} finally {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  try { if ($installed) { Invoke-Msi '/x' 'cleanup.log' } }
  finally {
    Remove-ItemProperty $runKey Cotal -ErrorAction SilentlyContinue
    Remove-LocalUser -Name $username -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $probe.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
}
