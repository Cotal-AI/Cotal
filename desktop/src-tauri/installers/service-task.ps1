param([Parameter(Mandatory=$true)][ValidateSet('inspect','disable','enable','start','census','end','held','watch','recover')][string]$Action)
function Write-SetupStep([string]$Step) {
  try {
    $elapsed=[long]([DateTime]::UtcNow-[Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime()).TotalMilliseconds
    $directory=[IO.Path]::Combine($env:LOCALAPPDATA,'CotalSetup')
    $null=[IO.Directory]::CreateDirectory($directory)
    $file=[IO.Path]::Combine($directory,'helper.log')
    $line='{"action":"'+$script:Action+'","step":"'+$Step+'","elapsedMs":'+$elapsed+',"pid":'+$PID+'}'
    [IO.File]::AppendAllText($file,$line+"`n",[Text.UTF8Encoding]::new($false))
    $lines=[IO.File]::ReadAllLines($file)
    if($lines.Length -gt 200){[IO.File]::WriteAllLines($file,$lines[($lines.Length-200)..($lines.Length-1)],[Text.UTF8Encoding]::new($false))}
  } catch { # Diagnostics must not replace the action's result.
  }
}
Write-SetupStep 'start'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = [IO.Path]::GetFullPath($env:COTAL_SETUP_ROOT).TrimEnd('\')
# No command may run before its module is loaded below. PowerShell looks for it in every module of the computer first, which took 15 to
# 23 seconds on computers with many modules when the app started this.
$statePath = [IO.Path]::Combine($env:LOCALAPPDATA,'CotalSetup\service-update.json')
Write-SetupStep 'identity-read'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "cotal-daemon-$sid"
function File-Digest([string]$Path) {
  Write-SetupStep 'digest'
  $stream=[IO.File]::OpenRead($Path)
  $algorithm=[Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
  finally { $algorithm.Dispose(); $stream.Dispose() }
}
function Get-TaskUser($task) {
  Write-SetupStep 'principal-read'
  $user = $task.Definition.Principal.UserId
  if ($user -match '^S-1-') { return $user }
  return ([Security.Principal.NTAccount]::new($user)).Translate([Security.Principal.SecurityIdentifier]).Value
}
# This installation's own service whose record is gone, for example because Cotal's data folder was deleted. Setup pauses it for
# the copy like a recorded one, and the app gives it its record back.
function Get-UnrecordedTask($task) {
  $actions = $task.Definition.Actions
  $principal = $task.Definition.Principal
  if ($actions.Count -ne 1 -or $actions.Item(1).Arguments -cne '--daemon' -or (Get-TaskUser $task) -cne $sid -or $principal.LogonType -ne 3 -or $principal.RunLevel -ne 0) { throw 'A scheduled task with the name of the Cotal service does something else. Remove it in Task Scheduler, then run setup again.' }
  return @{ task=$task; receipt=$null; receiptDigest='unrecorded' }
}
function Get-OwnedTask {
  $receiptPath = Join-Path $env:LOCALAPPDATA 'Cotal\daemon\service-unit.json'
  Write-SetupStep 'scheduler-create'
  $scheduler = New-Object -ComObject Schedule.Service
  Write-SetupStep 'scheduler-connect'
  $scheduler.Connect()
  Write-SetupStep 'task-folder'
  $folder = $scheduler.GetFolder('\')
  Write-SetupStep 'task-read'
  $tasks = @($folder.GetTasks(1) | Where-Object { $_.Name -ceq $name })
  if ($tasks.Count -gt 0) {
    $action=$tasks[0].Definition.Actions
    if ($action.Count -eq 1 -and ![string]::Equals($action.Item(1).Path,(Join-Path $root 'cotal-desktop.exe'),[StringComparison]::OrdinalIgnoreCase)) {
      $belongsHere=$false
      if (Test-Path -LiteralPath $receiptPath) {
        Write-SetupStep 'foreign-receipt-read'
        $record=Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
        if (Test-Path -LiteralPath $record.unitPath) {
          Write-SetupStep 'foreign-source-read'
          [xml]$recordedSource=Get-Content -Raw -LiteralPath $record.unitPath
          $belongsHere=[string]::Equals([string]$recordedSource.Task.Actions.Exec.Command,(Join-Path $root 'cotal-desktop.exe'),[StringComparison]::OrdinalIgnoreCase)
        }
      }
      if ($belongsHere) { throw 'The registered application task changed from its owned definition.' }
      return @{foreign=$true;task=$tasks[0]}
    }
  }
  $recorded = Test-Path -LiteralPath $receiptPath
  if (!$recorded -and $tasks.Count -eq 0) { return $null }
  if (!$recorded) { return Get-UnrecordedTask $tasks[0] }
  Write-SetupStep 'receipt-read'
  $receipt = Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
  $source = Join-Path $env:LOCALAPPDATA 'Cotal\daemon\service-task.xml'
  if ($receipt.v -ne 1 -or $receipt.mechanism -cne 'scheduled-task' -or $receipt.unit -cne $name -or $receipt.unitPath -cne $source -or $receipt.daemonHome) { throw 'The service receipt does not name this user and default daemon.' }
  if ((File-Digest $source) -cne $receipt.unitSha256) { throw 'The recorded task source changed.' }
  # Someone deleted the task and its record stayed. There is no service to pause, and the app's Start adds the task back.
  if ($tasks.Count -eq 0) { return $null }
  Write-SetupStep 'source-read'
  [xml]$xml = Get-Content -Raw -LiteralPath $source
  $task = $tasks[0]
  $actions = $task.Definition.Actions
  $principal = $task.Definition.Principal
  $user = Get-TaskUser $task
  if ($actions.Count -ne 1 -or $actions.Item(1).Path -cne [string]$xml.Task.Actions.Exec.Command -or $actions.Item(1).Arguments -cne [string]$xml.Task.Actions.Exec.Arguments -or $actions.Item(1).WorkingDirectory -cne [string]$xml.Task.Actions.Exec.WorkingDirectory -or $user -cne $sid -or $principal.LogonType -ne 3 -or $principal.RunLevel -ne 0) { throw 'The registered task no longer matches the owned definition.' }
  if (![string]::Equals($actions.Item(1).Path,(Join-Path $root 'cotal-desktop.exe'),[StringComparison]::OrdinalIgnoreCase) -or $actions.Item(1).Arguments -cne '--daemon') { throw 'The service belongs to another installation.' }
  return @{ task=$task; receipt=$receipt; receiptDigest=(File-Digest $receiptPath) }
}
try {
  Write-SetupStep 'module-management'
  Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"
  Write-SetupStep 'module-utility'
  Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
  Write-SetupStep 'module-cim'
  Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
  function Add-CensusType {
    if ('CensusProcess' -as [type]) { return }
    $savedCurrentDir = [Environment]::CurrentDirectory
    try {
      [Environment]::CurrentDirectory = $PSHOME
      Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CensusProcess {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder exe, ref uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr templateFile);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
}
'@
    } finally {
      [Environment]::CurrentDirectory = $savedCurrentDir
    }
  }
  function Get-FinalRoot {
    $finalRoot = $null
    $rootHandle = [CensusProcess]::CreateFileW($root, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
    if ($rootHandle -eq [IntPtr]::new(-1) -or $rootHandle -eq [IntPtr]::Zero) {
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      throw "Cannot identify installation folder $root (CreateFileW error $err). Run the installer again."
    }
    try {
      $rootSb = [Text.StringBuilder]::new(32768)
      $rootLen = [CensusProcess]::GetFinalPathNameByHandleW($rootHandle, $rootSb, [uint32]$rootSb.Capacity, 0)
      if ($rootLen -eq 0 -or $rootLen -ge $rootSb.Capacity) {
        $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        throw "Cannot identify installation folder $root (GetFinalPathNameByHandleW error $err). Run the installer again."
      }
      $finalRoot = $rootSb.ToString().TrimEnd('\')
    } finally {
      [CensusProcess]::CloseHandle($rootHandle) | Out-Null
    }
    if ([string]::IsNullOrWhiteSpace($finalRoot)) {
      throw "Cannot identify installation folder $root (empty final path). Run the installer again."
    }
    return $finalRoot
  }
  function Read-OwnedProcesses {
    Write-SetupStep 'process-list'
    if (!(Test-Path -LiteralPath $root -PathType Container)) {
      return @{ processes=@(); skipped=@(); executableNames=@() }
    }
    $exeSet = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in (Get-ChildItem -LiteralPath $root -Recurse -File -Filter '*.exe')) {
      $null = $exeSet.Add([string]$file.Name)
    }
    $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,Name,CreationDate,CommandLine)
    Add-CensusType
    $finalRoot = Get-FinalRoot
    $owned = @()
    $skipped = @()
    foreach ($row in $rows) {
      $isNamedCandidate = [bool]($row.Name -and $exeSet.Contains([string]$row.Name))
      $isWmiUnderRoot = [bool]($row.ExecutablePath -and $row.ExecutablePath.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase))
      if (!$isNamedCandidate -and !$isWmiUnderRoot) { continue }
      $created = if ($row.CreationDate) { $row.CreationDate.ToUniversalTime().ToString('o') } else { 'unknown' }
      if ($row.ExecutablePath) {
        $wmiHandle = [CensusProcess]::CreateFileW([string]$row.ExecutablePath, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
        if ($wmiHandle -eq [IntPtr]::new(-1) -or $wmiHandle -eq [IntPtr]::Zero) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          $wmiCheck = [CensusProcess]::OpenProcess(0x00001000, $false, [int]$row.ProcessId)
          if ($wmiCheck -eq [IntPtr]::Zero) {
            if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 87) { continue }
          } else {
            try {
              $wmiCode = [uint32]0
              if ([CensusProcess]::GetExitCodeProcess($wmiCheck, [ref]$wmiCode) -and $wmiCode -ne 259) { continue }
            } finally {
              [CensusProcess]::CloseHandle($wmiCheck) | Out-Null
            }
          }
          throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (WMI CreateFileW error $err). Close it before running setup again."
        }
        try {
          $wmiSb = [Text.StringBuilder]::new(32768)
          $wmiLen = [CensusProcess]::GetFinalPathNameByHandleW($wmiHandle, $wmiSb, [uint32]$wmiSb.Capacity, 0)
          if ($wmiLen -eq 0 -or $wmiLen -ge $wmiSb.Capacity) {
            $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (WMI GetFinalPathNameByHandleW error $err). Close it before running setup again."
          }
          $isWmiUnderRoot = $wmiSb.ToString().StartsWith($finalRoot+'\',[StringComparison]::OrdinalIgnoreCase)
        } finally {
          [CensusProcess]::CloseHandle($wmiHandle) | Out-Null
        }
      }
      $handle = [CensusProcess]::OpenProcess(0x00001000, $false, [int]$row.ProcessId)
      if ($handle -eq [IntPtr]::Zero) {
        $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if ($err -eq 87) { continue }
        if ($err -eq 5 -and $isNamedCandidate -and !$isWmiUnderRoot) {
          $skipped += @{ pid=[int]$row.ProcessId; name=[string]$row.Name; error='ERROR_ACCESS_DENIED (5)' }
          continue
        }
        throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (Win32 error $err). Close it before running setup again."
      }
      try {
        $exitCode = [uint32]0
        if (![CensusProcess]::GetExitCodeProcess($handle, [ref]$exitCode)) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (GetExitCodeProcess error $err). Close it before running setup again."
        }
        if ($exitCode -ne 259) { continue }
        $sb = [Text.StringBuilder]::new(32768)
        $size = [uint32]32768
        if (![CensusProcess]::QueryFullProcessImageNameW($handle, 0, $sb, [ref]$size)) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          $recheck = [uint32]0
          if ([CensusProcess]::GetExitCodeProcess($handle, [ref]$recheck) -and $recheck -ne 259) { continue }
          throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (QueryFullProcessImageNameW error $err). Close it before running setup again."
        }
        $rawImagePath = $sb.ToString()
        $fileHandle = [CensusProcess]::CreateFileW($rawImagePath, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
        if ($fileHandle -eq [IntPtr]::new(-1) -or $fileHandle -eq [IntPtr]::Zero) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          $recheck = [uint32]0
          if ([CensusProcess]::GetExitCodeProcess($handle, [ref]$recheck) -and $recheck -ne 259) { continue }
          throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (CreateFileW error $err). Close it before running setup again."
        }
        $finalImagePath = $null
        try {
          $finalSb = [Text.StringBuilder]::new(32768)
          $finalLen = [CensusProcess]::GetFinalPathNameByHandleW($fileHandle, $finalSb, [uint32]$finalSb.Capacity, 0)
          if ($finalLen -eq 0 -or $finalLen -ge $finalSb.Capacity) {
            $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (GetFinalPathNameByHandleW error $err). Close it before running setup again."
          }
          $finalImagePath = $finalSb.ToString()
        } finally {
          [CensusProcess]::CloseHandle($fileHandle) | Out-Null
        }
        $creationTime = [long]0; $exitTime = [long]0; $kernelTime = [long]0; $userTime = [long]0
        if (![CensusProcess]::GetProcessTimes($handle, [ref]$creationTime, [ref]$exitTime, [ref]$kernelTime, [ref]$userTime)) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          throw "Cannot identify $($row.Name) process $($row.ProcessId), parent $($row.ParentProcessId), created $created (GetProcessTimes error $err). Close it before running setup again."
        }
        $birth = $creationTime.ToString()
        # The retained Manager runtime is account data, outside the files this installer replaces.
        # Use the handle-resolved path so aliases cannot exempt an executable in the app runtime.
        $retainedManagerRoot = $finalRoot+'\daemon\mr\'
        if ($finalImagePath.StartsWith($finalRoot+'\',[StringComparison]::OrdinalIgnoreCase) -and !$finalImagePath.StartsWith($retainedManagerRoot,[StringComparison]::OrdinalIgnoreCase)) {
          # The service launcher is the installed app started with its --daemon argument; setup never ends it.
          $daemonLauncher = [bool]([string]$row.CommandLine -match '(^|\s)--daemon(\s|$)')
          $owned += @{ pid=[int]$row.ProcessId; parentPid=[int]$row.ParentProcessId; name=[string]$row.Name; path=($root + $finalImagePath.Substring($finalRoot.Length)); birth=$birth; daemon=$daemonLauncher }
        }
      } finally {
        [CensusProcess]::CloseHandle($handle) | Out-Null
      }
    }
    return @{ processes=$owned; skipped=$skipped; executableNames=@($exeSet | Sort-Object) }
  }
  # Ends exactly the processes the helper names (pid, start time and program, as a census reported them).
  # Each is opened once, and that one handle both checks it is still that process and ends it, so a process
  # id reused after the census is never ended. One that exited, changed, or belongs to another user is left.
  function Stop-OwnedProcesses {
    Write-SetupStep 'process-end'
    # An object, not a bare array: Windows PowerShell 5.1 returns a JSON array as one item.
    $targets = @(([string]$env:COTAL_SETUP_END | ConvertFrom-Json).targets)
    Add-CensusType
    $finalRoot = Get-FinalRoot
    $ended = @(); $left = @()
    foreach ($target in $targets) {
      # PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE
      $handle = [CensusProcess]::OpenProcess(0x00101001, $false, [int]$target.pid)
      if ($handle -eq [IntPtr]::Zero) {
        $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if ($err -eq 87 -or $err -eq 5) { $left += [int]$target.pid; continue }
        throw "Cannot open process $($target.pid) to end it (Win32 error $err)."
      }
      try {
        $exitCode = [uint32]0
        if (![CensusProcess]::GetExitCodeProcess($handle, [ref]$exitCode) -or $exitCode -ne 259) { $left += [int]$target.pid; continue }
        $creationTime = [long]0; $exitTime = [long]0; $kernelTime = [long]0; $userTime = [long]0
        if (![CensusProcess]::GetProcessTimes($handle, [ref]$creationTime, [ref]$exitTime, [ref]$kernelTime, [ref]$userTime) -or $creationTime.ToString() -cne [string]$target.birth) { $left += [int]$target.pid; continue }
        $sb = [Text.StringBuilder]::new(32768)
        $size = [uint32]32768
        if (![CensusProcess]::QueryFullProcessImageNameW($handle, 0, $sb, [ref]$size)) { $left += [int]$target.pid; continue }
        $fileHandle = [CensusProcess]::CreateFileW($sb.ToString(), 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
        if ($fileHandle -eq [IntPtr]::new(-1) -or $fileHandle -eq [IntPtr]::Zero) { $left += [int]$target.pid; continue }
        try {
          $finalSb = [Text.StringBuilder]::new(32768)
          $finalLen = [CensusProcess]::GetFinalPathNameByHandleW($fileHandle, $finalSb, [uint32]$finalSb.Capacity, 0)
          $finalImagePath = if ($finalLen -gt 0 -and $finalLen -lt $finalSb.Capacity) { $finalSb.ToString() } else { '' }
        } finally {
          [CensusProcess]::CloseHandle($fileHandle) | Out-Null
        }
        if (!$finalImagePath.StartsWith($finalRoot+'\',[StringComparison]::OrdinalIgnoreCase) -or ![string]::Equals(($root + $finalImagePath.Substring($finalRoot.Length)), [string]$target.path, [StringComparison]::OrdinalIgnoreCase)) { $left += [int]$target.pid; continue }
        if (![CensusProcess]::TerminateProcess($handle, 1)) {
          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
          if ([CensusProcess]::GetExitCodeProcess($handle, [ref]$exitCode) -and $exitCode -ne 259) { $left += [int]$target.pid; continue }
          throw "Could not end $($target.path) process $($target.pid) (TerminateProcess error $err)."
        }
        if ([CensusProcess]::WaitForSingleObject($handle, 10000) -ne 0) { throw "$($target.path) process $($target.pid) did not end within 10 seconds." }
        $ended += [int]$target.pid
      } finally {
        [CensusProcess]::CloseHandle($handle) | Out-Null
      }
    }
    return @{ ended=$ended; left=$left }
  }
  # The processes Restart Manager says hold any of these files, by pid and program name.
  function Get-HeldBy([uint32]$session, [string[]]$batch) {
    if ([HeldFiles]::RmRegisterResources($session, [uint32]$batch.Count, $batch, 0, [IntPtr]::Zero, 0, $null) -ne 0) { return @() }
    $needed = [uint32]0; $count = [uint32]0; $reasons = [uint32]0
    $result = [HeldFiles]::RmGetList($session, [ref]$needed, [ref]$count, $null, [ref]$reasons)
    if ($needed -eq 0) { return @() }
    $info = New-Object 'HeldFiles+RM_PROCESS_INFO[]' $needed
    $count = $needed
    if ([HeldFiles]::RmGetList($session, [ref]$needed, [ref]$count, $info, [ref]$reasons) -ne 0) { return @() }
    return @($info[0..($count - 1)] | ForEach-Object { @{ pid = [int]$_.Process.dwProcessId; name = [string]$_.strAppName } })
  }
  if ($Action -eq 'census') {
    ConvertTo-Json -InputObject (Read-OwnedProcesses) -Depth 5 -Compress
    Write-SetupStep 'return'; exit 0
  }
  if ($Action -eq 'end') {
    ConvertTo-Json -InputObject (Stop-OwnedProcesses) -Depth 5 -Compress
    Write-SetupStep 'return'; exit 0
  }
  # Which processes hold files of this installation open, by Windows Restart Manager: read only, it ends
  # nothing and changes nothing. Setup runs it when the copy stopped partway (code 25), so the stop can say
  # which file was held and by what. One session per call, over every file in the installation.
  if ($Action -eq 'held') {
    Write-SetupStep 'held-list'
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HeldFiles {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmStartSession(out uint session, int flags, System.Text.StringBuilder key);
  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint session);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmRegisterResources(uint session, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
}
'@
    $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    $rows = @()
    # A Restart Manager session keeps every file registered in it, so each batch, and each file a batch is
    # narrowed to, gets its own session. It reports processes, not which file of a batch each one holds.
    function Get-HeldInSession([string[]]$paths) {
      $session = [uint32]0
      if ([HeldFiles]::RmStartSession([ref]$session, 0, [Text.StringBuilder]::new(64)) -ne 0) { throw 'Restart Manager could not start a session.' }
      try { return @(Get-HeldBy $session $paths) } finally { [HeldFiles]::RmEndSession($session) | Out-Null }
    }
    for ($i = 0; $i -lt $files.Count; $i += 200) {
      $batch = [string[]]($files[$i..([Math]::Min($i + 199, $files.Count - 1))])
      if ((Get-HeldInSession $batch).Count -eq 0) { continue }
      foreach ($file in $batch) {
        foreach ($p in (Get-HeldInSession ([string[]]@($file)))) { $rows += @{ file = $file.Substring($root.Length + 1); pid = $p.pid; name = $p.name } }
      }
    }
    ConvertTo-Json -InputObject @{ held = @($rows) } -Depth 4 -Compress
    Write-SetupStep 'return'; exit 0
  }
  $owned = Get-OwnedTask
  if ($Action -eq 'recover') {
    Write-SetupStep 'handover-check'
    if (!(Test-Path -LiteralPath $statePath)) { 'none'; Write-SetupStep 'return'; exit 0 }
    $state=$null
    $damaged=$false
    $recoveryMessage='An unreadable or invalid setup handover was repaired. Prior running state was unknown, so no service was started.'
    try {
      Write-SetupStep 'handover-read'
      $state=Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
      if ($state.schema -ne 1 -or $state.phase -notin @('preparing','copying','ready') -or $state.installPath -isnot [string]) { $damaged=$true }
      elseif (![string]::Equals($state.installPath,$root,[StringComparison]::OrdinalIgnoreCase)) {
        $damaged=$true
        if (!(Test-Path -LiteralPath $state.installPath -PathType Container)) { $recoveryMessage='The setup handover named an installation folder that no longer exists. It was repaired. Prior running state was unknown, so no service was started.' }
        else { $recoveryMessage='The setup handover named another installation. It was repaired. Prior running state was unknown, so no service was started.' }
      }
    } catch { $damaged=$true }
    if (!$damaged -and $state.phase -eq 'ready') {
      if ($state.installed -and (!$owned -or $owned.foreign -or $owned.receiptDigest -cne $state.receiptDigest)) { throw 'The owned task changed during interrupted setup.' }
      $restorePending=$state.installed -and (($state.taskEnabled -and !$owned.task.Enabled) -or ($state.running -and $owned.task.GetInstances(0).Count -eq 0))
      if (!$restorePending) {
        Write-SetupStep 'handover-remove-ready'
        Remove-Item -LiteralPath $statePath
        'none'; Write-SetupStep 'return'; exit 0
      }
    }
    if (!$damaged -and $state.phase -eq 'preparing' -and $state.oldPid) {
      Write-SetupStep 'old-process-read'
      $process=Get-Process -Id $state.oldPid -ErrorAction SilentlyContinue
      if ($process -and $process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ceq $state.oldBirth) {
        if (!$owned -or $owned.foreign -or $owned.receiptDigest -cne $state.receiptDigest) { throw 'The original service ownership changed during preparation.' }
        Write-SetupStep 'task-restore'
        $owned.task.Enabled=[bool]$state.taskEnabled
        Write-SetupStep 'handover-remove-preparing'
        Remove-Item -LiteralPath $statePath
        'none'; Write-SetupStep 'return'; exit 0
      }
    }
    $scan=Read-OwnedProcesses
    $ownedRows=@($scan.processes)
    $apps=[Collections.Generic.HashSet[int]]::new()
    foreach($row in $ownedRows) { if ([string]::Equals($row.path,(Join-Path $root 'cotal-desktop.exe'),[StringComparison]::OrdinalIgnoreCase)) { $null=$apps.Add([int]$row.pid) } }
    do {
      $changed=$false
      foreach($row in $ownedRows) { if ($apps.Contains([int]$row.parentPid) -and $apps.Add([int]$row.pid)) { $changed=$true } }
    } while($changed)
    $live=@($ownedRows | Where-Object { !$apps.Contains([int]$_.pid) })
    if ($live.Count -ne 0) {
      $names=@($live | ForEach-Object { '{0} ({1})' -f $_.name,$_.pid }) -join ', '
      # The service is only called off where that was read: it ran before the earlier setup, and has no instance now.
      $serviceOff=!$damaged -and $state.installed -and $state.running -and $owned -and !$owned.foreign -and $owned.task.GetInstances(0).Count -eq 0
      $unfinished=$(if ($serviceOff) { 'An earlier setup did not finish, so the background service stays off until setup finishes.' } else { 'An earlier setup did not finish.' })
      throw "Close programs using this installation before retrying: $names. $unfinished"
    }
    if ($owned -and !$owned.foreign -and $owned.task.GetInstances(0).Count -ne 0) { throw 'The owned task still has a native instance. No replacement was authorized.' }
    if ($damaged) {
      $state=@{schema=1;installPath=$root;targetVersion=$env:COTAL_SETUP_VERSION;oldVersion=$null;installed=[bool]($owned -and !$owned.foreign);foreign=[bool]($owned -and $owned.foreign);taskEnabled=[bool]($owned -and !$owned.foreign -and $owned.task.Enabled);running=$false;receiptDigest=$(if($owned -and !$owned.foreign){$owned.receiptDigest}else{$null});skippedProcesses=@($scan.skipped);executableNames=@($scan.executableNames);phase='copying';recoveryMessage=$recoveryMessage}
    } else {
      if ($state.installed -and (!$owned -or $owned.foreign -or $owned.receiptDigest -cne $state.receiptDigest)) { throw 'The owned task changed during interrupted setup.' }
      $state.phase='copying'
      # A recovered handover was not prepared by this run, so drain never rolls it back.
      $state.PSObject.Properties.Remove('preparedHere')
      $state.PSObject.Properties.Remove('preparedBy')
      $state.targetVersion=$env:COTAL_SETUP_VERSION
      $state | Add-Member -NotePropertyName skippedProcesses -NotePropertyValue @($scan.skipped) -Force
      $state | Add-Member -NotePropertyName executableNames -NotePropertyValue @($scan.executableNames) -Force
    }
    if ($owned -and !$owned.foreign) {
      Write-SetupStep 'task-disable-recovery'
      $owned.task.Enabled=$false
      if ($owned.task.Enabled -or $owned.task.GetInstances(0).Count -ne 0) { throw 'The owned task did not confirm disabled zero-instance state for recovery.' }
    }
    Write-SetupStep 'handover-write'
    [IO.File]::WriteAllText($statePath,($state|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    'recover'; Write-SetupStep 'return'; exit 0
  }
  if ($owned -and $owned.foreign) {
    if ($Action -ne 'inspect' -and $Action -ne 'recover') { throw 'The service belongs to another installation and was not changed.' }
    '{"installed":false,"foreign":true}'; Write-SetupStep 'return'; exit 0
  }
  if (!$owned) {
    if ($Action -ne 'inspect') { throw 'No owned service was installed.' }
    '{"installed":false}'; Write-SetupStep 'return'; exit 0
  }
  $task = $owned.task
  # What the service's launcher and everything it started have used so far. While nobody answers yet, setup compares two looks: a service
  # that starts slowly uses the processor or the disk, and one that ended has no launcher any more.
  if ($Action -eq 'watch') {
    $desktop=Join-Path $root 'cotal-desktop.exe'
    $rows=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount)
    $launcher=@($rows | Where-Object { $_.ExecutablePath -and [string]::Equals($_.ExecutablePath,$desktop,[StringComparison]::OrdinalIgnoreCase) -and [string]$_.CommandLine -match '(^|\s)--daemon(\s|$)' } | Sort-Object CreationDate -Descending | Select-Object -First 1)
    $run=$null; $cpu=[long]0; $bytes=[long]0
    if ($launcher.Count -eq 1) {
      $run="$($launcher[0].ProcessId)-$($launcher[0].CreationDate.ToUniversalTime().ToString('o'))"
      $tree=[Collections.Generic.HashSet[int]]::new()
      $null=$tree.Add([int]$launcher[0].ProcessId)
      do {
        $changed=$false
        foreach($row in $rows) { if ($tree.Contains([int]$row.ParentProcessId) -and $tree.Add([int]$row.ProcessId)) { $changed=$true } }
      } while($changed)
      foreach($row in $rows) { if ($tree.Contains([int]$row.ProcessId)) { $cpu+=[long](($row.KernelModeTime+$row.UserModeTime)/10000); $bytes+=[long]($row.ReadTransferCount+$row.WriteTransferCount) } }
    }
    ConvertTo-Json -InputObject @{ instances=[int]$task.GetInstances(0).Count; run=$run; cpuMs=$cpu; bytes=$bytes } -Compress
    Write-SetupStep 'return'; exit 0
  }
  Write-SetupStep 'task-action'
  switch ($Action) {
    'disable' { $task.Enabled = $false; if ($task.Enabled) { throw 'The owned task did not become disabled.' } }
    'enable' { $task.Enabled = $true; if (!$task.Enabled) { throw 'The owned task did not become enabled.' } }
    'start' { if (!$task.Enabled) { throw 'The owned task is disabled.' }; if ($task.GetInstances(0).Count -eq 0) { $null = $task.Run($null) } }
  }
  # Task Scheduler gives the service what is saved for this account, and this person's own value goes before the computer's. Empty where
  # neither names a folder, and null where that can't be read.
  $settings=$null
  try { $settings=[string]@('User','Machine' | ForEach-Object { [Environment]::GetEnvironmentVariable('XDG_CONFIG_HOME',$_) } | Where-Object { $_ })[0] } catch { }
  ConvertTo-Json -InputObject @{ installed=$true; enabled=[bool]$task.Enabled; instances=[int]$task.GetInstances(0).Count; receiptDigest=$owned.receiptDigest; unit=$name; settings=$settings } -Compress
} catch {
  Write-SetupStep 'error'
  $message=$_.Exception.Message -replace '[\r\n\x00-\x1f]',' '
  $resultDirectory=Join-Path $env:LOCALAPPDATA 'CotalSetup'
  $null=New-Item -ItemType Directory -Path $resultDirectory -Force
  $result=@{schema=1;outcome='refused';code=21;message=$message;activeAgents=0;fromVersion=$null;toVersion=$env:COTAL_SETUP_VERSION;completedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Compress
  Write-SetupStep 'result-write'
  [IO.File]::WriteAllText((Join-Path $resultDirectory 'result.json'),$result,[Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $resultDirectory 'message.txt'),$message+"`r`n")
  [Console]::Error.WriteLine($message)
  exit 21
} finally { Write-SetupStep 'exit' }
