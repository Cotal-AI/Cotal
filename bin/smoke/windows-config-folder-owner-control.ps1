# Who owns the first-created Cotal config folder, for a standard account and for an elevated one. Read only apart from the
# folders it makes and the local account it adds and removes; it writes nothing under the runner's own profile.
#
# The runner's token is elevated, so a folder it makes is owned by the Administrators group. A standard local account made
# here makes the same folders in its own profile through a normal (unelevated) token. Each folder is read back with icacls
# and with the owner reported by .NET, so the two accounts' results can be compared without assuming either.
#
# The standard half cannot be silent and cannot die on one folder. The probe writes the folders it resolves from its own token
# and the environment values it inherited as the first thing in its result file, before it touches any folder, and every folder
# read catches its own error and reports it. The account is started three ways, in this order, until one resolves a profile of
# its own: Start-Process -Credential, the same with -UseNewEnvironment, and a scheduled task that runs as the account with a
# stored password. Every attempt's result file, stdout and stderr are printed whatever happens.
# Run from the repo root, as an administrator (it creates and deletes the account).
$ErrorActionPreference = "Stop"
$user = "cotalowner"
$password = "Cx1!" + [guid]::NewGuid().ToString("N").Substring(0, 10)
$shared = "C:\cotal-owner-control"
$probe = Join-Path $shared "probe.ps1"
$ps = Join-Path $PSHOME "pwsh.exe"
$runnerProfile = [Environment]::GetFolderPath("UserProfile")

function Show-File([string]$label, [string]$path) {
  Write-Host "-- ${label}:"
  if (Test-Path $path) { $text = Get-Content $path -Raw; if ($text) { Write-Host $text } else { Write-Host "(empty)" } } else { Write-Host "(no such file)" }
}

function Read-Result([string]$path) {
  if (-not (Test-Path $path)) { return $null }
  try { return Get-Content $path -Raw | ConvertFrom-Json } catch { Write-Host "the result file is not JSON: $($_.Exception.Message)"; return $null }
}

New-Item -ItemType Directory -Force $shared | Out-Null
icacls $shared /grant "Everyone:(OI)(CI)F" | Out-Null
@'
param([string]$Out)
$ErrorActionPreference = "Continue"
$result = [ordered]@{}
function Save { $result | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 $Out }

# FIRST, before any folder is touched: who this is, what the environment says and what the token resolves.
try {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $result.account = $id.Name
  $result.sid = $id.User.Value
  $result.elevated = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { $result.accountError = $_.Exception.Message }
$result.environmentValues = [ordered]@{ APPDATA = $env:APPDATA; LOCALAPPDATA = $env:LOCALAPPDATA; USERPROFILE = $env:USERPROFILE }
$resolved = [ordered]@{ applicationData = $null; localApplicationData = $null; userProfile = $null }
foreach ($pair in @(@("applicationData", "ApplicationData"), @("localApplicationData", "LocalApplicationData"), @("userProfile", "UserProfile"))) {
  try { $resolved[$pair[0]] = [Environment]::GetFolderPath($pair[1]) } catch { $resolved[$pair[0]] = "error: $($_.Exception.Message)" }
}
$result.resolvedFromToken = $resolved
$result.environmentDiffersFromToken = ($resolved.applicationData -ne $env:APPDATA) -or ($resolved.userProfile -ne $env:USERPROFILE)
Save

function Owner-Of([string]$path) {
  $profile = $resolved.userProfile
  $shown = if ($profile) { $path.Replace($profile, "<profile>") } else { $path }
  try {
    if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ path = $shown; exists = $false } }
    $acl = Get-Acl -LiteralPath $path
    return [pscustomobject]@{ path = $shown; exists = $true; owner = $acl.Owner; ownerSid = ($acl.GetOwner([Security.Principal.SecurityIdentifier])).Value
      icacls = @(icacls $path | ForEach-Object { $_.Replace($path, "<folder>").Trim() } | Where-Object { $_ -and $_ -notmatch "^Successfully" }) }
  } catch { return [pscustomobject]@{ path = $shown; error = $_.Exception.Message } }
}

try { $result.integrity = @(whoami /groups /fo csv /nh | Where-Object { $_ -match "S-1-16-" } | ForEach-Object { ($_ -replace '"', '' -split ',')[0] }) } catch { $result.integrity = "unreadable: $($_.Exception.Message)" }
$result.beforeProbe = @($resolved.localApplicationData, $resolved.applicationData, $resolved.userProfile | Where-Object { $_ } | ForEach-Object { Owner-Of $_ })
Save

$folder = if ($resolved.applicationData) { Join-Path $resolved.applicationData "Cotal" } else { $null }
if ($folder) {
  $result.existedBefore = Test-Path -LiteralPath $folder
  try { if (-not $result.existedBefore) { New-Item -ItemType Directory -Path $folder -ErrorAction Stop | Out-Null } } catch { $result.createError = $_.Exception.Message }
  $result.folders = @($folder, $resolved.applicationData, $resolved.localApplicationData, $resolved.userProfile | Where-Object { $_ } | Select-Object -Unique | ForEach-Object { Owner-Of $_ })
}
Save
'@ | Set-Content -Encoding utf8 $probe

net user $user $password /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw "could not create the local user $user" }
$taskName = "cotal-owner-control-probe"
try {
  $credential = New-Object System.Management.Automation.PSCredential(".\$user", (ConvertTo-SecureString $password -AsPlainText -Force))
  Write-Host "== standard account (no elevation requested), shell $ps, runner profile $runnerProfile"

  function Invoke-Attempt([string]$name, [switch]$NewEnvironment) {
    $out = Join-Path $shared "$name.json"; $so = Join-Path $shared "$name.stdout.txt"; $se = Join-Path $shared "$name.stderr.txt"
    Remove-Item $out, $so, $se -ErrorAction SilentlyContinue
    Write-Host "== attempt: $name"
    try {
      $arguments = @{ FilePath = $ps; ArgumentList = @("-NoProfile", "-NonInteractive", "-File", "`"$probe`"", "-Out", "`"$out`""); Credential = $credential; LoadUserProfile = $true
        WorkingDirectory = $shared; PassThru = $true; WindowStyle = "Hidden"; RedirectStandardOutput = $so; RedirectStandardError = $se }
      if ($NewEnvironment) { $arguments.UseNewEnvironment = $true }
      $started = Start-Process @arguments
      $finished = $started.WaitForExit(60000)
      Write-Host "start: ok, pid $($started.Id), finished within 60 s: $finished, exit code: $(if ($finished) { $started.ExitCode } else { 'still running' })"
      if (-not $finished) { Stop-Process -Id $started.Id -Force -ErrorAction SilentlyContinue }
    } catch { Write-Host "START FAILED: $($_.Exception.GetType().FullName): $($_.Exception.Message)" }
    Show-File "$name result file" $out; Show-File "$name stdout" $so; Show-File "$name stderr" $se
    return Read-Result $out
  }

  function Invoke-TaskAttempt([string]$name) {
    $out = Join-Path $shared "$name.json"
    Remove-Item $out -ErrorAction SilentlyContinue
    Write-Host "== attempt: $name (a scheduled task that runs as the account, run level limited)"
    try {
      $action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -NonInteractive -File `"$probe`" -Out `"$out`"" -WorkingDirectory $shared
      Register-ScheduledTask -TaskName $taskName -Action $action -User ".\$user" -Password $password -RunLevel Limited -Force | Out-Null
      Start-ScheduledTask -TaskName $taskName
      # Wait for the result file, and for the task to stop running; give up after 90 s either way.
      $deadline = (Get-Date).AddSeconds(90)
      do {
        Start-Sleep -Seconds 2
        $state = (Get-ScheduledTask -TaskName $taskName).State
      } while ((Get-Date) -lt $deadline -and ($state -eq "Running" -or -not (Test-Path $out)))
      $info = Get-ScheduledTaskInfo -TaskName $taskName
      Write-Host "task: state $((Get-ScheduledTask -TaskName $taskName).State), last result $($info.LastTaskResult), last run $($info.LastRunTime)"
    } catch { Write-Host "TASK FAILED: $($_.Exception.GetType().FullName): $($_.Exception.Message)" }
    finally { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }
    Show-File "$name result file" $out
    return Read-Result $out
  }

  $own = { param($r) $r -and $r.resolvedFromToken.userProfile -and $r.resolvedFromToken.userProfile -ne $runnerProfile }
  $standard = Invoke-Attempt "standard"
  if (-not (& $own $standard)) {
    Write-Host "== the standard account has no profile of its own in that attempt (resolved: $($standard.resolvedFromToken.userProfile)); trying a new environment"
    $standard = Invoke-Attempt "standard-new-environment" -NewEnvironment
  }
  if (-not (& $own $standard)) {
    Write-Host "== still no profile of its own (resolved: $($standard.resolvedFromToken.userProfile)); trying a scheduled task as the account"
    $standard = Invoke-TaskAttempt "standard-scheduled-task"
  }
  if (-not (& $own $standard)) { Write-Host "NO ATTEMPT gave the standard account a profile of its own; every file printed above is what each one wrote" }

  $adminOut = Join-Path $shared "admin.json"
  $folder = Join-Path ([Environment]::GetFolderPath("ApplicationData")) "Cotal"
  if (Test-Path $folder) { Write-Host "== the runner's Cotal config folder already exists; the elevated probe reads it as it is" }
  Write-Host "== elevated runner account:"
  & $ps -NoProfile -File $probe -Out $adminOut
  Show-File "elevated result file" $adminOut
} finally {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  net user $user /delete | Out-Null
}
