# Checks the Cotal setup program on a computer that has no Node, no npm, no other package manager for them and no Cotal files.
# Runs on a disposable GitHub-hosted runner. It deletes Node and the package managers from that runner first.
#
#   check-clean-computer-windows.ps1 -New <setup.exe>
#   check-clean-computer-windows.ps1 -New <setup.exe> -Old <setup.exe>
#
# With -New alone: the setup program runs, the background service starts and Cotal sets up its connections to the agent apps.
# With -Old: a published version that needed npm ran here first, failed to set up those connections and recorded the failure.
# The new setup program runs over it and reaches the same end with no repair.
# Signing in, a Manager and a started agent need a test account and are not part of this.
param([Parameter(Mandatory = $true)][string]$New, [string]$Old)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'This deletes Node and installs Cotal: run it only on a disposable runner.' }
$New = (Resolve-Path -LiteralPath $New).Path
if ($Old) { $Old = (Resolve-Path -LiteralPath $Old).Path }
$total = $(if ($Old) { 8 } else { 6 })
$passed = 0
$step = ''
$root = Join-Path $env:LOCALAPPDATA 'Cotal'
$node = Join-Path $root 'node.exe'
$runtime = Join-Path $root 'runtime'
$config = Join-Path $env:APPDATA 'Cotal'
$tools = 'node', 'nodejs', 'npm', 'npx', 'corepack', 'yarn', 'yarnpkg', 'pnpm', 'pnpx', 'bun', 'bunx', 'deno', 'n', 'nvm', 'fnm', 'volta', 'choco', 'scoop'

function Begin-Step([string]$name) { $script:step = $name; Write-Host "`n== $name" }
function Pass { $script:passed++; Write-Host "ok   $script:step" }
function Need($condition, [string]$message) { if (!$condition) { throw $message } }
# A new terminal and the service's scheduled task both read this PATH from the registry.
function Registry-Path { (@([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) | Where-Object { $_ }) -join ';' }
# What a person's session gives a program: none of the runner's own variables.
$session = 'ALLUSERSPROFILE', 'APPDATA', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'COMPUTERNAME', 'ComSpec', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'OS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'PUBLIC', 'SystemDrive', 'SystemRoot',
  'TEMP', 'TMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'windir'
function Run([string]$file, [string]$arguments, [string]$text = '', [int]$seconds = 900) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $file; $info.Arguments = $arguments; $info.WorkingDirectory = $env:USERPROFILE
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $info.EnvironmentVariables.Clear()
  foreach ($name in $session) { $value = [Environment]::GetEnvironmentVariable($name); if ($value) { $info.EnvironmentVariables[$name] = $value } }
  $info.EnvironmentVariables['Path'] = Registry-Path
  $info.EnvironmentVariables['DO_NOT_TRACK'] = '1'
  $process = [System.Diagnostics.Process]::Start($info)
  $output = $process.StandardOutput.ReadToEndAsync(); $errors = $process.StandardError.ReadToEndAsync()
  if ($text) { $process.StandardInput.Write("$text`n") }
  $process.StandardInput.Close()
  if (!$process.WaitForExit($seconds * 1000)) { $process.Kill(); throw "$file did not finish within $seconds seconds" }
  return @{ code = $process.ExitCode; output = $output.Result.Trim(); errors = $errors.Result.Trim() }
}
# The app starts these same two files, in both versions.
function Cotal([string]$arguments, [string]$text = '') { Run $node "`"$runtime\dist\cotal.js`" $arguments" $text }
function App([string]$request) { ((Cotal 'daemon desktop' $request).output -split "`r?`n")[-1] }
function Reply([string]$request) { $line = App $request; if ($line) { $line | ConvertFrom-Json } }

function No-Tools([string[]]$names) {
  $found = @(foreach ($name in $names) { if ((Run "$env:SystemRoot\System32\where.exe" $name).code -eq 0) { "$name in a new Command Prompt" } })
  $list = ($names | ForEach-Object { "'$_'" }) -join ','
  $shell = Run "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" "-NoLogo -NonInteractive -Command `"foreach (`$n in $list) { if (Get-Command `$n -ErrorAction SilentlyContinue) { `$n } }; 'looked'`""
  $lines = @($shell.output -split "`r?`n")
  Need ($lines[-1] -eq 'looked') "a new PowerShell did not look: $($shell.output) $($shell.errors)"
  $found += @($lines | Where-Object { $_ -ne 'looked' } | ForEach-Object { "$_ in a new PowerShell" })
  Write-Host "looked for $($names.Count) commands in a new Command Prompt and a new PowerShell: $($found.Count) found"
  Need ($found.Count -eq 0) "still there: $($found -join ', ')"
}
function Install([string]$setup) {
  $process = Start-Process -FilePath $setup -ArgumentList '/S' -PassThru
  if (!$process.WaitForExit(600000)) { throw 'the setup program did not finish within 10 minutes' }
  Need ($process.ExitCode -in 0, 3010) "the setup program exited $($process.ExitCode)"
  $version = (Get-Content -Raw -LiteralPath (Join-Path $runtime 'package.json') | ConvertFrom-Json).version
  Write-Host "installed version $version"
  return $version
}
function Start-Service {
  $line = App '{"op":"install"}'
  Write-Host $line
  $reply = $line | ConvertFrom-Json
  Need ($reply.event -eq 'result' -and $reply.ok -eq $true -and $reply.result.installed -eq $true) 'the background service did not start'
}
function Service-Version { $reply = Reply '{"op":"status"}'; if ($reply -and $reply.ok -eq $true) { $reply.result.version } }

try {
  Begin-Step 'the computer has no Node, no npm and no Cotal'
  $removed = 0
  $folders = @(($env:Path + ';' + (Registry-Path)) -split ';' | Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') } | Sort-Object -Unique)
  foreach ($folder in $folders) {
    foreach ($name in $tools + 'cotal') {
      foreach ($extension in '', '.exe', '.cmd', '.bat', '.com', '.ps1') {
        $file = Join-Path $folder "$name$extension"
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force; $removed++; Write-Host "removed $file" }
      }
    }
  }
  Write-Host "removed $removed commands"
  No-Tools ($tools + 'cotal')
  foreach ($place in $root, $config, (Join-Path $env:USERPROFILE '.cotal'), (Join-Path $env:APPDATA 'ai.cotal.desktop'), (Join-Path $env:LOCALAPPDATA 'ai.cotal.desktop'),
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Cotal') { Need (!(Test-Path -LiteralPath $place)) "already there: $place" }
  Need (!(Get-ScheduledTask -TaskName 'cotal-daemon-*' -ErrorAction SilentlyContinue)) 'a Cotal background service is already registered'
  Pass

  if ($Old) {
    Begin-Step 'the older version is installed and its background service starts'
    $before = Install $Old
    Start-Service
    Pass

    Begin-Step 'the older version cannot set up its connections without npm, and records that'
    $seed = Cotal 'ext seed'
    Write-Host $seed.errors
    Need ($seed.code -ne 0) 'the older version did not fail, so there is nothing to recover from'
    Need ($seed.errors -match 'cannot run "npm": not found on PATH') 'it failed for another reason'
    $record = Get-Content -Raw -LiteralPath (Join-Path $config 'seed\reconcile.cursor.json') | ConvertFrom-Json
    Write-Host "recorded: $($record.failed)"
    Need ($record.failed -match 'cannot run "npm": not found on PATH') 'it did not record the failure'
    Pass
  }

  Begin-Step 'the package installs'
  $want = Install $New
  if ($Old) { Need ($want -ne $before) 'the new setup program left the older version in place' }
  Pass

  if ($Old) {
    Begin-Step 'the background service moves to the new version by itself'
    $answered = $null
    for ($i = 0; $i -lt 60; $i++) {
      # The setup program may still be replacing the files this asks through.
      try { $answered = Service-Version } catch { $answered = $null }
      if ($answered -eq $want) { break }
      Start-Sleep -Seconds 5
    }
    Write-Host "the service answers as version $(if ($answered) { $answered } else { 'none' })"
    Need ($answered -eq $want) "the service did not move to $want"
  } else {
    Begin-Step 'the background service starts'
    Start-Service
    Need ((Service-Version) -eq $want) "the service does not answer as $want"
  }
  Pass

  Begin-Step 'Cotal sets up its connections to the agent apps'
  $seed = Cotal 'ext seed'
  Need ($seed.code -eq 0) "ext seed exited $($seed.code): $($seed.errors)"
  $expected = @(Get-ChildItem -LiteralPath (Join-Path $runtime 'seeded-connectors') -Directory | Where-Object Name -ne '_shared').Count
  $listing = (Cotal 'ext list --json').output | ConvertFrom-Json
  $items = @($listing.result.items)
  $items | ForEach-Object { Write-Host "$($_.pkg) $($_.version)" }
  $warnings = $(if ($listing.PSObject.Properties['warnings']) { @($listing.warnings).Count } else { 0 })
  Need ($expected -gt 0 -and $items.Count -eq $expected -and @($items | Where-Object version -ne $want).Count -eq 0 -and $warnings -eq 0) "expected $expected connections of version $want and no warning"
  # The Windows app keeps one set of connections for all its versions. The stamp there says they are complete.
  $stamp = Join-Path $config 'seed\stamp.json'
  Need ((Test-Path -LiteralPath $stamp) -and (Get-Content -Raw -LiteralPath $stamp | ConvertFrom-Json).generation -eq $want) 'the connections are not recorded as complete'
  Write-Host "complete: $stamp"
  Need (!(Test-Path -LiteralPath (Join-Path $config 'seed\reconcile.cursor.json'))) 'a setup of the connections is still open'
  Pass

  Begin-Step 'the app lists the agent apps it can install'
  $apps = Reply '{"op":"agent-apps"}'
  Need ($apps -and $apps.ok -eq $true -and @($apps.result.apps).Count -gt 0) 'no agent apps are listed'
  $apps.result.apps | ForEach-Object { Write-Host "$($_.name) $($_.state)" }
  Pass

  Begin-Step 'there is still no Node and no npm on the computer'
  No-Tools $tools
  Pass
} catch {
  Write-Host "$passed of $total steps passed. The first that did not: $step"
  throw
}
if ($passed -ne $total) { throw "$passed of $total steps passed" }
Write-Host "`n$passed of $total steps passed"
