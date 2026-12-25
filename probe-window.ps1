param([Parameter(Mandatory = $true)][string]$Label)
$ErrorActionPreference = 'Stop'
$bin = Join-Path $env:USERPROFILE '.local\bin'
New-Item -ItemType Directory -Force $bin | Out-Null
[Environment]::SetEnvironmentVariable('Path', "$bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
$setups = @(Get-ChildItem -Recurse -LiteralPath setup -Filter '*-setup.exe')
if ($setups.Count -ne 1) { throw "expected one setup program, found $($setups.Count)" }
$process = Start-Process -FilePath $setups[0].FullName -ArgumentList '/S' -PassThru
if (!$process.WaitForExit(600000)) { throw 'the setup program did not finish' }
Write-Host "setup exited $($process.ExitCode)"
node probe-window.mjs $Label
exit $LASTEXITCODE
