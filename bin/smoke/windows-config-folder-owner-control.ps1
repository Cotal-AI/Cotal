# Who owns the first-created Cotal config folder, for a standard account and for an elevated one. Read only apart from the
# folders it makes and the local account it adds and removes; it writes nothing under the runner's own profile.
#
# The runner's token is elevated, so a folder it makes is owned by the Administrators group. A standard local account made
# here makes the same folders in its own profile through a normal (unelevated) token. Each folder is read back with icacls
# and with the owner reported by .NET, so the two accounts' results can be compared without assuming either.
# Run from the repo root, as an administrator (it creates and deletes the account).
$ErrorActionPreference = "Stop"
$user = "cotalowner"
$password = "Cx1!" + [guid]::NewGuid().ToString("N").Substring(0, 10)
$shared = "C:\cotal-owner-control"
$probe = Join-Path $shared "probe.ps1"

New-Item -ItemType Directory -Force $shared | Out-Null
icacls $shared /grant "Everyone:(OI)(CI)F" | Out-Null
@'
param([string]$Out)
$ErrorActionPreference = "Stop"
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$folder = Join-Path $env:APPDATA "Cotal"
$parents = @($folder, (Split-Path $folder -Parent), $env:USERPROFILE) | Select-Object -Unique
$made = Test-Path $folder
if (-not $made) { New-Item -ItemType Directory -Path $folder | Out-Null }
$rows = foreach ($path in $parents) {
  $acl = Get-Acl -LiteralPath $path
  [pscustomobject]@{ path = $path.Replace($env:USERPROFILE, "<profile>"); owner = $acl.Owner; ownerSid = ($acl.GetOwner([Security.Principal.SecurityIdentifier])).Value; icacls = @(icacls $path | ForEach-Object { $_.Replace($path, "<folder>").Trim() } | Where-Object { $_ -and $_ -notmatch "^Successfully" }) }
}
[pscustomobject]@{ account = $id.Name; sid = $id.User.Value; elevated = $elevated; existedBefore = $made; folders = $rows } | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 $Out
'@ | Set-Content -Encoding utf8 $probe

net user $user $password /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw "could not create the local user $user" }
try {
  $credential = New-Object System.Management.Automation.PSCredential(".\$user", (ConvertTo-SecureString $password -AsPlainText -Force))
  $standardOut = Join-Path $shared "standard.json"
  $ps = Join-Path $PSHOME "pwsh.exe"
  Start-Process $ps -ArgumentList "-NoProfile", "-File", "`"$probe`"", "-Out", "`"$standardOut`"" -Credential $credential -LoadUserProfile -WorkingDirectory $shared -Wait -WindowStyle Hidden
  Write-Host "== standard account (no elevation requested):"
  if (Test-Path $standardOut) { Get-Content $standardOut -Raw | Write-Host } else { Write-Host "no result file: the standard account's probe did not run" }

  $adminOut = Join-Path $shared "admin.json"
  $folder = Join-Path $env:APPDATA "Cotal"
  if (Test-Path $folder) { Write-Host "== the runner's Cotal config folder already exists; the elevated probe reads it as it is" }
  & $ps -NoProfile -File $probe -Out $adminOut
  Write-Host "== elevated runner account:"
  Get-Content $adminOut -Raw | Write-Host
} finally {
  net user $user /delete | Out-Null
}
