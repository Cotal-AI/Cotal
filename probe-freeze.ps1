# Trial, not for merge: suspend the installed background service and everything it started. Prints how many processes that was.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Trial -Name Native -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process); [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);'
$all = Get-CimInstance Win32_Process
$found = @($all | Where-Object { $_.Name -eq 'cotal-desktop.exe' -and $_.CommandLine -match '--daemon' })
for ($i = 0; $i -lt $found.Count; $i++) { $found += @($all | Where-Object { $_.ParentProcessId -eq $found[$i].ProcessId -and $_.CreationDate -ge $found[$i].CreationDate }) }
foreach ($one in $found) { $code = [Trial.Native]::NtSuspendProcess([Trial.Native]::OpenProcess(0x0800, $false, $one.ProcessId)); "$($one.Name) $($one.ProcessId) $code" }
if (-not $found.Count) { throw 'no service process' }
