# Who owns the first-created Cotal config folder, for a standard account and for an elevated one. Read only apart from the
# folders it makes and the local account it adds and removes; it writes nothing under the runner's own profile.
#
# The runner's token is elevated, so a folder it makes is owned by the Administrators group. A standard local account made
# here makes the same folders in its own profile through a normal (unelevated) token. Each folder is read back with icacls
# and with the owner reported by .NET, so the two accounts' results can be compared without assuming either.
# The standard half cannot be silent: its process output and errors go to files that are printed whatever happens, with the
# exit code, and the probe writes its own exception text to the result file.
# Run from the repo root, as an administrator (it creates and deletes the account).
$ErrorActionPreference = "Stop"
$user = "cotalowner"
$password = "Cx1!" + [guid]::NewGuid().ToString("N").Substring(0, 10)
$shared = "C:\cotal-owner-control"
$probe = Join-Path $shared "probe.ps1"

function Show-File([string]$label, [string]$path) {
  Write-Host "-- ${label}:"
  if (Test-Path $path) { $text = Get-Content $path -Raw; if ($text) { Write-Host $text } else { Write-Host "(empty)" } } else { Write-Host "(no such file)" }
}

New-Item -ItemType Directory -Force $shared | Out-Null
icacls $shared /grant "Everyone:(OI)(CI)F" | Out-Null
@'
param([string]$Out)
$ErrorActionPreference = "Stop"
function Owner-Of([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ path = $path.Replace($env:USERPROFILE, "<profile>"); exists = $false } }
  $acl = Get-Acl -LiteralPath $path
  [pscustomobject]@{ path = $path.Replace($env:USERPROFILE, "<profile>"); exists = $true; owner = $acl.Owner; ownerSid = ($acl.GetOwner([Security.Principal.SecurityIdentifier])).Value
    icacls = @(icacls $path | ForEach-Object { $_.Replace($path, "<folder>").Trim() } | Where-Object { $_ -and $_ -notmatch "^Successfully" }) }
}
try {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $elevated = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $folder = Join-Path $env:APPDATA "Cotal"
  # What a fresh profile looks like, before this probe makes anything.
  $before = @($env:LOCALAPPDATA, $env:APPDATA, $env:USERPROFILE) | ForEach-Object { Owner-Of $_ }
  $existed = Test-Path $folder
  if (-not $existed) { New-Item -ItemType Directory -Path $folder | Out-Null }
  $after = @($folder, (Split-Path $folder -Parent), $env:USERPROFILE) | Select-Object -Unique | ForEach-Object { Owner-Of $_ }
  # The integrity level is a side fact: if reading it fails, that is recorded in its own field and nothing else is lost.
  $integrity = try { @(whoami /groups /fo csv /nh | Where-Object { $_ -match "S-1-16-" } | ForEach-Object { ($_ -replace '"', '' -split ',')[0] }) } catch { "unreadable: $($_.Exception.Message)" }
  [pscustomobject]@{ account = $id.Name; sid = $id.User.Value; elevated = $elevated; integrity = $integrity; existedBefore = $existed; beforeProbe = $before; folders = $after } | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8 $Out
} catch {
  [pscustomobject]@{ failed = $true; message = $_.Exception.Message; position = "$($_.InvocationInfo.PositionMessage)"; account = [Security.Principal.WindowsIdentity]::GetCurrent().Name } | ConvertTo-Json | Set-Content -Encoding utf8 $Out
  exit 1
}
'@ | Set-Content -Encoding utf8 $probe

net user $user $password /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw "could not create the local user $user" }
try {
  $credential = New-Object System.Management.Automation.PSCredential(".\$user", (ConvertTo-SecureString $password -AsPlainText -Force))
  $standardOut = Join-Path $shared "standard.json"
  $stdout = Join-Path $shared "standard.stdout.txt"
  $stderr = Join-Path $shared "standard.stderr.txt"
  $ps = Join-Path $PSHOME "pwsh.exe"
  Write-Host "== standard account (no elevation requested), shell $ps"
  $started = $null
  try {
    $started = Start-Process $ps -ArgumentList "-NoProfile", "-NonInteractive", "-File", "`"$probe`"", "-Out", "`"$standardOut`"" -Credential $credential -LoadUserProfile -WorkingDirectory $shared -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $finished = $started.WaitForExit(60000)
    Write-Host "start: ok, pid $($started.Id), finished within 60 s: $finished, exit code: $(if ($finished) { $started.ExitCode } else { 'still running' })"
    if (-not $finished) { Stop-Process -Id $started.Id -Force -ErrorAction SilentlyContinue }
  } catch {
    Write-Host "START FAILED: $($_.Exception.GetType().FullName): $($_.Exception.Message)"
    Write-Host "  at $($_.InvocationInfo.PositionMessage)"
  }
  Show-File "standard result file" $standardOut
  Show-File "standard process stdout" $stdout
  Show-File "standard process stderr" $stderr
  if (-not (Test-Path $standardOut)) { Write-Host "NO RESULT: the standard account's probe wrote nothing; the three files above are all there is" }

  $adminOut = Join-Path $shared "admin.json"
  $folder = Join-Path $env:APPDATA "Cotal"
  if (Test-Path $folder) { Write-Host "== the runner's Cotal config folder already exists; the elevated probe reads it as it is" }
  Write-Host "== elevated runner account:"
  & $ps -NoProfile -File $probe -Out $adminOut
  Show-File "elevated result file" $adminOut
} finally {
  net user $user /delete | Out-Null
}
