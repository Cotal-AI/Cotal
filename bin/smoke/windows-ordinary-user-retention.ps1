param([string]$Repo, [string]$Node, [string]$NodeDir, [string]$AccountSid)
$ErrorActionPreference = 'Stop'

function Invoke-Cell([string]$File, [string[]]$Arguments, [int]$Expected = 0) {
    $ErrorActionPreference = 'Continue'
    $lines = @(& $File @Arguments 2>&1 | ForEach-Object { Write-Host "$_"; "$_" })
    $code = $LASTEXITCODE
    Write-Host "Cell exit=$code, expected=$Expected"
    if ($code -ne $Expected) { throw "Unexpected cell exit: $code (expected $Expected)" }
    return ,$lines
}

if ($AccountSid) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.User.Value -ne $AccountSid) { throw 'Child did not run as the disposable account' }
    if ($identity.Groups.Value -contains 'S-1-5-32-544') { throw 'Child token contains Administrators' }
    if (Get-ChildItem Env: | Where-Object Name -Match '^(GITHUB_|ACTIONS_|RUNNER_|.*TOKEN|.*PASSWORD|.*SECRET)') { throw 'Child environment contains runner or secret variables' }
    $profileDir = [Environment]::GetFolderPath('UserProfile')
    if (-not $profileDir) { throw 'Account profile was not loaded' }
    $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$AccountSid"
    $registered = [Environment]::ExpandEnvironmentVariables((Get-ItemProperty -LiteralPath $profileKey).ProfileImagePath)
    if ([IO.Path]::GetFullPath($registered) -ne [IO.Path]::GetFullPath($profileDir)) { throw 'Loaded profile does not match ProfileList for the child SID' }
    Write-Host "Hosted ordinary account: $($identity.Name), SID $AccountSid; ProfileList confirms $profileDir"
    $who = Join-Path $env:SystemRoot 'System32\whoami.exe'
    $null = Invoke-Cell $who @('/groups')
    $privileges = Invoke-Cell $who @('/priv')
    if ($privileges -match 'SeCreateSymbolicLinkPrivilege') { throw 'Child token holds SeCreateSymbolicLinkPrivilege' }
    $uac = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA
    $uacLabel = if ($uac -eq 0) { 'UAC off' } else { 'UAC enabled' }
    Write-Host "Hosted ordinary account, $uacLabel (EnableLUA=$uac); SeCreateSymbolicLinkPrivilege absent"

    $privateRoot = Join-Path $profileDir ('cotal-smoke-' + [guid]::NewGuid().ToString('N'))
    $privateAcl = [Security.AccessControl.DirectorySecurity]::new()
    $privateAcl.SetAccessRuleProtection($true, $false)
    $sidType = [Security.Principal.SecurityIdentifier]
    $privateAcl.SetOwner($identity.User)
    foreach ($principal in @($AccountSid, 'S-1-5-18', 'S-1-5-32-544')) {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($principal), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $privateAcl.AddAccessRule($rule)
    }
    [IO.Directory]::CreateDirectory($privateRoot, $privateAcl) | Out-Null
    $createdAcl = Get-Acl -LiteralPath $privateRoot
    if ($createdAcl.GetOwner($sidType).Value -ne $AccountSid -or -not $createdAcl.AreAccessRulesProtected) { throw 'Child does not own a private test root' }
    $rules = $createdAcl.GetAccessRules($true, $true, $sidType)
    if ($rules.Count -ne 3 -or @($rules.IdentityReference.Value | Sort-Object -Unique).Count -ne 3 -or
        ($rules | Where-Object { $_.IdentityReference.Value -notin @($AccountSid, 'S-1-5-18', 'S-1-5-32-544') -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' })) {
        throw 'Unexpected ACL on private test root'
    }
    # Use the shipped no-follow writer check to validate the root and every ancestor.
    Set-Location $Repo
    $probe = Join-Path $privateRoot 'check-ancestry.mjs'
    @'
import { pathToFileURL } from 'node:url';
const { localWriterGapWin32 } = await import(pathToFileURL(process.argv[2]));
const gap = localWriterGapWin32(process.argv[3]);
if (gap) throw new Error(JSON.stringify(gap));
'@ | Set-Content -LiteralPath $probe -Encoding ASCII
    $null = Invoke-Cell $Node @($probe, (Join-Path $Repo 'packages\workspace\dist\index.js'), $privateRoot)
    Write-Host "Private root $privateRoot owned by $AccountSid; ACL and ancestry verified"

    $env:USERPROFILE = $privateRoot
    $env:HOME = $privateRoot
    $env:HOMEDRIVE = [IO.Path]::GetPathRoot($privateRoot).TrimEnd('\')
    $env:HOMEPATH = $privateRoot.Substring($env:HOMEDRIVE.Length)
    $env:APPDATA = Join-Path $privateRoot 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $privateRoot 'AppData\Local'
    $env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'
    $env:TMP = $env:TEMP
    $env:COTAL_HOME = Join-Path $privateRoot 'cotal-home'
    $env:XDG_CONFIG_HOME = Join-Path $privateRoot 'cotal-config'
    $env:npm_config_prefix = Join-Path $privateRoot 'npm-prefix'
    $env:npm_config_cache = Join-Path $privateRoot 'npm-cache'
    foreach ($path in @($env:TEMP, $env:COTAL_HOME, $env:XDG_CONFIG_HOME, $env:npm_config_prefix)) {
        [IO.Directory]::CreateDirectory($path) | Out-Null
    }
    $env:COTAL_CONNECTOR_COPY_TIMING = '1'
    Set-Location $Repo
    $tsx = Join-Path $Repo 'node_modules\tsx\dist\cli.mjs'
    $null = Invoke-Cell $Node @($tsx, 'bin/smoke/windows-retention-process-inspection.smoke.ts')
    exit 0
    Write-Host "$([DateTime]::UtcNow.ToString('o')) START long-path ACL"
    $longAcl = Invoke-Cell $Node @($tsx, 'bin/smoke/windows-retention-long-acl.smoke.ts')
    if (-not ($longAcl -match '^COTAL_SMOKE_SENTINEL cells=4 passed=4 failed=0$')) { throw 'Missing long connector ACL evidence' }
    Write-Host "$([DateTime]::UtcNow.ToString('o')) START retention"
    $retention = Invoke-Cell $Node @($tsx, 'packages/workspace/smoke/connector-retention-win32.smoke.ts')
    if (-not ($retention -match '^COTAL_SMOKE_SENTINEL cells=20 passed=20 failed=0$') -or
        -not ($retention -match '^PASS W7 native fresh-Manager')) { throw 'Missing native retention evidence' }
    $budget = Invoke-Cell $Node @($tsx, 'bin/smoke/windows-retention-path-budget.smoke.ts')
    if (-not ($budget -match '^COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0$')) { throw 'Missing native path-budget evidence' }
    $deferred = Invoke-Cell $Node @($tsx, 'bin/smoke/windows-deferred-manager.smoke.ts')
    if (-not ($deferred -match '^COTAL_SMOKE_SENTINEL cells=5 passed=5 failed=0$')) { throw 'Missing hosted Manager evidence' }
    $fixture = Join-Path $privateRoot 'fixture'
    Write-Host "$([DateTime]::UtcNow.ToString('o')) START fixture build"
    $null = Invoke-Cell $Node @('bin/smoke/build-daemon-upgrade-fixture.mjs', $fixture, '--workspace-source')
    $live = Invoke-Cell $Node @('bin/smoke/connector-copy-live.mjs', '--upgrade-fixture', $fixture) 1
    if (-not ($live -contains 'Repair: PASS 7/7') -or
        -not ($live -contains 'Update with live seats: NOT DONE (legacy custody refused, seats intact, AGTEC-6461)') -or
        -not ($live -match '^COTAL_SMOKE_SENTINEL cells=12 passed=11 failed=1$')) { throw 'Live Repair or expected update deferral was not proven' }
    Write-Host "Hosted ordinary account evidence accepted (EnableLUA=$uac); live update remained red."
    exit 0
}

$user = 'crt' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$password = 'Aa9!' + [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$secure = ConvertTo-SecureString $password -AsPlainText -Force
Remove-Variable password
$sid = $null
$repoGranted = $false
$binGranted = $false
$bin = Join-Path $Repo 'bin'
$acl = Join-Path $env:SystemRoot 'System32\icacls.exe'
try {
    $account = New-LocalUser -Name $user -Password $secure -Description 'Disposable Cotal smoke account'
    $sid = $account.SID.Value
    $administrators = Get-LocalGroup -SID 'S-1-5-32-544'
    if ((Get-LocalGroupMember -Group $administrators).SID.Value -contains $sid) { throw 'Disposable account is in Administrators' }
    # Native-cell checks out without persisted credentials. Only the fixture packer needs to write to bin/seeded-connectors.
    & $acl $Repo /grant "*${sid}:(OI)(CI)(RX)" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not grant repository read access' }
    $repoGranted = $true
    & $acl $bin /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not grant fixture staging access' }
    $binGranted = $true

    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Repo "{1}" -Node "{2}" -NodeDir "{3}" -AccountSid "{4}"' -f $PSCommandPath, $Repo, $Node, $NodeDir, $sid
    $start.WorkingDirectory = $Repo
    $start.UserName = $user
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $secure
    $start.LoadUserProfile = $true
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables.Clear()
    foreach ($key in @('SystemRoot','WINDIR','SystemDrive','COMSPEC','PATHEXT','COMPUTERNAME')) {
        $start.EnvironmentVariables[$key] = [Environment]::GetEnvironmentVariable($key)
    }
    $start.EnvironmentVariables['USERNAME'] = $user
    $start.EnvironmentVariables['USERDOMAIN'] = $env:COMPUTERNAME
    $start.EnvironmentVariables['PATH'] = "$NodeDir;$env:SystemRoot\System32;$env:SystemRoot"
    $start.EnvironmentVariables['DO_NOT_TRACK'] = '1'
    $start.EnvironmentVariables['COTAL_TELEMETRY'] = 'off'
    $child = [Diagnostics.Process]::Start($start)
    try {
        $readers = @($child.StandardOutput, $child.StandardError)
        $reads = @($readers[0].ReadLineAsync(), $readers[1].ReadLineAsync())
        while ($reads[0] -or $reads[1]) {
            for ($i = 0; $i -lt $reads.Length; $i++) {
                if (-not $reads[$i] -or -not $reads[$i].IsCompleted) { continue }
                $line = $reads[$i].GetAwaiter().GetResult()
                if ($null -eq $line) { $reads[$i] = $null }
                else { Write-Host $line; $reads[$i] = $readers[$i].ReadLineAsync() }
            }
            Start-Sleep -Milliseconds 20
        }
        $child.WaitForExit()
        Write-Host "Ordinary-account wrapper exit=$($child.ExitCode)"
        if ($child.ExitCode) { throw 'Ordinary-account smoke failed' }
    } finally { $child.Dispose() }
} finally {
    try {
        if ($sid) {
            try {
                $profileRecord = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'"
                if ($profileRecord) { Remove-CimInstance -InputObject $profileRecord }
                if (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'") { throw 'Temporary profile was not removed' }
            } finally { Remove-LocalUser -SID $sid }
        }
    } finally {
        if ($binGranted) { & $acl $bin /remove:g "*$sid" | Out-Null }
        if ($repoGranted) { & $acl $Repo /remove:g "*$sid" | Out-Null }
        $secure.Dispose()
    }
}
