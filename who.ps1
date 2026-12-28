# Says which programs have the app's update record files open. It only reads: it changes, renames and deletes nothing.
# powershell -NoProfile -ExecutionPolicy Bypass -File who.ps1            one look
# powershell -NoProfile -ExecutionPolicy Bypass -File who.ps1 -Seconds 20  looks again and again, and prints each change
param([string]$Folder = (Join-Path $env:APPDATA 'ai.cotal.desktop'), [int]$Seconds = 0)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class WhoHas {
  [StructLayout(LayoutKind.Sequential)] public struct Unique { public int Id; public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Info {
    public Unique Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public int Type; public uint Status; public uint Session; public int Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, IntPtr a, uint services, IntPtr s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] list, ref uint reasons);
  public static string Of(string file) {
    uint handle; int error = RmStartSession(out handle, 0, new StringBuilder(64));
    if (error != 0) return "could not ask (session, " + error + ")";
    try {
      error = RmRegisterResources(handle, 1, new string[] { file }, 0, IntPtr.Zero, 0, IntPtr.Zero);
      if (error != 0) return "could not ask (register, " + error + ")";
      uint needed = 0, count = 0, reasons = 0;
      error = RmGetList(handle, out needed, ref count, null, ref reasons);
      if (error == 0) return "nobody";
      if (error != 234) return "could not ask (list, " + error + ")";
      Info[] list = new Info[needed + 8]; count = (uint)list.Length;
      error = RmGetList(handle, out needed, ref count, list, ref reasons);
      if (error != 0) return "could not ask (second list, " + error + ")";
      List<string> names = new List<string>();
      for (int i = 0; i < count; i++) names.Add(list[i].App + " (pid " + list[i].Process.Id + (list[i].Service == "" ? "" : ", service " + list[i].Service) + ")");
      return string.Join("; ", names.ToArray());
    } finally { RmEndSession(handle); }
  }
}
'@
function Now { [DateTime]::UtcNow.ToString('HH:mm:ss.fff') + ' UTC' }
function Try-Open([string]$path, [scriptblock]$how) { try { $stream = & $how $path; $stream.Dispose(); 'yes' } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; 'no, ' + $e.Message } }
$names = @(Get-ChildItem -LiteralPath $Folder -Filter 'desktop-update-run*' | ForEach-Object { $_.FullName })
foreach ($file in $names) {
  "$(Now) $(Split-Path -Leaf $file)"
  "    open in: $([WhoHas]::Of($file))"
  "    can be opened alone: $(Try-Open $file { param($p) [IO.File]::Open($p, 'Open', 'Read', 'None') })"
  "    may be deleted by this user: $(Try-Open $file { param($p) New-Object IO.FileStream($p, [IO.FileMode]::Open, [Security.AccessControl.FileSystemRights]::Delete, [IO.FileShare]'ReadWrite, Delete', 4096, [IO.FileOptions]::None) })"
}
if ($Seconds -gt 0) {
  "$(Now) watching for $Seconds seconds"
  $before = @{}; $until = [DateTime]::UtcNow.AddSeconds($Seconds)
  while ([DateTime]::UtcNow -lt $until) {
    foreach ($file in $names) { $who = [WhoHas]::Of($file); if ($before[$file] -ne $who) { "$(Now) $(Split-Path -Leaf $file) is open in: $who"; $before[$file] = $who } }
    Start-Sleep -Milliseconds 40
  }
  "$(Now) end"
}
