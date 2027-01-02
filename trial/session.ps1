# An ordinary account of this computer signs in to Windows, in a session of its own beside the runner's. Its programs are then started by Windows, as for a person.
param([Parameter(Mandatory)][string]$Script, [string[]]$More = @(), [int]$Minutes = 40, [string]$Folder = 'C:\trial')
$ErrorActionPreference = 'Stop'
Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -Name AllowDevelopmentWithoutDevLicense -Value 0
New-Item -ItemType Directory $Folder -Force | Out-Null
icacls $Folder /grant '*S-1-5-32-545:(OI)(CI)M' /T /Q | Out-Null
$plain = 'Aa1!' + (-join ((1..24) | ForEach-Object { [char](Get-Random -Minimum 97 -Maximum 123) })); Write-Output "::add-mask::$plain"
New-LocalUser -Name ada -Password (ConvertTo-SecureString $plain -AsPlainText -Force) -AccountNeverExpires -PasswordNeverExpires | Out-Null
foreach ($group in 'S-1-5-32-545', 'S-1-5-32-555') { Add-LocalGroupMember -SID $group -Member ada }
$server = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
Set-ItemProperty $server -Name fDenyTSConnections -Value 0; Set-ItemProperty "$server\WinStations\RDP-Tcp" -Name UserAuthentication -Value 0
Start-Service TermService
New-Item 'HKCU:\Software\Microsoft\Terminal Server Client' -Force | Out-Null
Set-ItemProperty 'HKCU:\Software\Microsoft\Terminal Server Client' -Name AuthenticationLevelOverride -Value 0 -Type DWord
cmdkey /generic:TERMSRV/127.0.0.2 /user:"$env:COMPUTERNAME\ada" /pass:$plain | Out-Null
$view = Start-Process "$env:SystemRoot\System32\mstsc.exe" -ArgumentList '/v:127.0.0.2', '/w:1280', '/h:900' -PassThru
$until = (Get-Date).AddSeconds(120); $there = $false
while (-not $there -and (Get-Date) -lt $until) { Start-Sleep -Seconds 2; $there = [bool](query user 2>$null | Select-String '^[ >]*ada\s.*\bActive\b') }
query session
if (-not $there) { "no session for the ordinary account; the viewer $(if ($view.HasExited) { 'ended with ' + $view.ExitCode } else { "shows '$((Get-Process -Id $view.Id).MainWindowTitle)'" })"; exit 1 }
"signed in to Windows as an ordinary account"
$node = Join-Path $Folder 'node.exe'; Copy-Item (Get-Command node).Source $node
$out = Join-Path $Folder 'out.txt'; $err = Join-Path $Folder 'err.txt'; $code = Join-Path $Folder 'code.txt'
$start = Join-Path $Folder 'start.cmd'
@('@echo off', "cd /d $Folder") + $More + @("`"$node`" `"$Script`" > `"$out`" 2> `"$err`"", "echo %ERRORLEVEL% > `"$code`"") | Set-Content -Encoding ascii $start
$sid = (Get-LocalUser ada).SID.Value
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c `"$start`""
Register-ScheduledTask -TaskName trial -Action $action -Principal (New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited) -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 2)) | Out-Null
Start-ScheduledTask trial
$until = (Get-Date).AddMinutes($Minutes); $shown = 0
function Show { if (Test-Path $out) { $lines = @(Get-Content $out -ErrorAction SilentlyContinue); if ($lines.Count -gt $script:shown) { $lines[$script:shown..($lines.Count - 1)] | Write-Output; $script:shown = $lines.Count } } }
$ask = Join-Path $Folder 'ask.txt'
while (-not (Test-Path $code) -and (Get-Date) -lt $until) {
  Start-Sleep -Seconds 2; Show
  # What only an administrator of the computer may switch.
  if (Test-Path $ask) {
    Start-Sleep -Milliseconds 300; $what = (Get-Content $ask -Raw).Trim()
    if ($what -in 'links-on', 'links-off') { Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -Name AllowDevelopmentWithoutDevLicense -Value $(if ($what -eq 'links-on') { 1 } else { 0 }); "administrator: $what" }
    Remove-Item $ask
  }
}
Start-Sleep -Seconds 1; Show
if (Test-Path $err) { Get-Content $err | Select-Object -Last 30 }
if (-not (Test-Path $code)) { "no end after $Minutes minutes"; exit 1 }
exit [int](Get-Content $code)
