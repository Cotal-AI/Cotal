# Records when each of the given processes exits, with its exit code and exit time, for the setup proof.
# It opens each process once for synchronize and limited query access only, so it can't end, suspend or
# signal anything, and it holds no file of the installation. It stops when the stop file appears, when
# every process has exited, or after 15 minutes. One JSON object per line in the output file.
param([Parameter(Mandatory=$true)][string]$Pids, [Parameter(Mandatory=$true)][string]$Out, [Parameter(Mandatory=$true)][string]$Stop)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WatchProcess {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
}
'@
function Write-Line($value) { [IO.File]::AppendAllText($Out, (ConvertTo-Json -InputObject $value -Compress -Depth 4) + "`n") }
$open = @{}
$failed = @()
foreach ($text in ($Pids -split ',' | Where-Object { $_ -ne '' })) {
  $id = [int]$text
  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
  $handle = [WatchProcess]::OpenProcess(0x00101000, $false, $id)
  if ($handle -eq [IntPtr]::Zero) { $failed += @{ pid = $id; error = [Runtime.InteropServices.Marshal]::GetLastWin32Error() }; continue }
  $creation = [long]0; $exit = [long]0; $kernel = [long]0; $user = [long]0
  $null = [WatchProcess]::GetProcessTimes($handle, [ref]$creation, [ref]$exit, [ref]$kernel, [ref]$user)
  $open[$id] = @{ handle = $handle; birth = $creation.ToString() }
}
Write-Line @{ event = 'watching'; at = [DateTime]::UtcNow.ToString('o'); pids = @($open.Keys | ForEach-Object { @{ pid = $_; birth = $open[$_].birth } }); failed = $failed }
$deadline = [DateTime]::UtcNow.AddMinutes(15)
while ($open.Count -gt 0 -and -not (Test-Path -LiteralPath $Stop) -and [DateTime]::UtcNow -lt $deadline) {
  foreach ($id in @($open.Keys)) {
    $handle = $open[$id].handle
    $code = [uint32]0
    if ([WatchProcess]::GetExitCodeProcess($handle, [ref]$code) -and $code -ne 259) {
      $creation = [long]0; $exit = [long]0; $kernel = [long]0; $user = [long]0
      $null = [WatchProcess]::GetProcessTimes($handle, [ref]$creation, [ref]$exit, [ref]$kernel, [ref]$user)
      Write-Line @{ event = 'exit'; pid = $id; birth = $open[$id].birth; code = $code; codeHex = ('0x{0:X8}' -f $code); exitedAt = [DateTime]::FromFileTimeUtc($exit).ToString('o'); seenAt = [DateTime]::UtcNow.ToString('o') }
      $null = [WatchProcess]::CloseHandle($handle)
      $open.Remove($id)
    }
  }
  Start-Sleep -Milliseconds 100
}
Write-Line @{ event = 'stopped'; at = [DateTime]::UtcNow.ToString('o'); stillRunning = @($open.Keys) }
foreach ($id in @($open.Keys)) { $null = [WatchProcess]::CloseHandle($open[$id].handle) }
