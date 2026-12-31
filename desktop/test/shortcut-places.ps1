# Places Cotal.lnk files for one case, calls the Shortcuts function of the given check-presence-windows.ps1 (read
# from the file unchanged) with the case's installer kind, checks its verdict and removes the links. Runs only in an
# elevated session (the MSI cases write the common folders) of a profile without a Cotal.lnk.
#   A            NSIS, two Start menu links, no desktop link
#   B            NSIS, one Start menu link, no desktop link
#   C            NSIS, a user and a common desktop link, no Start menu link
#   D            MSI, a common Start menu link, a desktop link only in the user profile (wrong scope)
#   E            NSIS, a Start menu link, a desktop link in a desktop subfolder (not on the desktop)
#   NsisControl  NSIS, one user Start menu link and one user desktop link: accepted
#   MsiControl   MSI, one common Start menu link and one common desktop link: accepted
param([Parameter(Mandatory)][string]$Script, [Parameter(Mandatory)][ValidateSet('A', 'B', 'C', 'D', 'E', 'NsisControl', 'MsiControl')][string]$Case)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class CellLink {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink {}
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
  interface IShellLinkW {
    void GetPath(IntPtr a, int b, IntPtr c, int d); void GetIDList(out IntPtr a); void SetIDList(IntPtr a);
    void GetDescription(IntPtr a, int b); void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string a);
    void GetWorkingDirectory(IntPtr a, int b); void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string a);
    void GetArguments(IntPtr a, int b); void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string a);
    void GetHotkey(out short a); void SetHotkey(short a); void GetShowCmd(out int a); void SetShowCmd(int a);
    void GetIconLocation(IntPtr a, int b, out int c); void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string a, int b);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string a, int b); void Resolve(IntPtr a, int b);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string a);
  }
  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)] struct PropVariant { public ushort vt; public ushort r1, r2, r3; public IntPtr p; public IntPtr p2; }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  interface IPropertyStore {
    void GetCount(out uint a); void GetAt(uint a, out PropertyKey b); void GetValue(ref PropertyKey a, out PropVariant b);
    void SetValue(ref PropertyKey a, ref PropVariant b); void Commit();
  }
  public static void Create(string lnk, string target, string aumid) {
    var link = (IShellLinkW)new ShellLink();
    link.SetPath(target);
    var key = new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
    var value = new PropVariant { vt = 31, p = Marshal.StringToCoTaskMemUni(aumid) };
    try { var store = (IPropertyStore)link; store.SetValue(ref key, ref value); store.Commit(); }
    finally { Marshal.FreeCoTaskMem(value.p); }
    ((IPersistFile)link).Save(lnk, true);
  }
}
'@
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Script).Path, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Shortcuts' }, $true)
if (!$fn) { throw "No Shortcuts function in $Script" }
. ([scriptblock]::Create($fn.Extent.Text))

$roots = @('Desktop', 'CommonDesktopDirectory', 'StartMenu', 'CommonStartMenu') | ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ -and (Test-Path $_) }
$before = @($roots | ForEach-Object { Get-ChildItem $_ -Filter 'Cotal.lnk' -Recurse -ErrorAction SilentlyContinue })
if ($before.Count) { throw "This profile already holds Cotal.lnk files: $($before.FullName -join ', ')" }

$programs = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs'
$commonPrograms = Join-Path ([Environment]::GetFolderPath('CommonStartMenu')) 'Programs'
$desktop = [Environment]::GetFolderPath('Desktop')
$commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
$start = @{ nsis = [Environment]::GetFolderPath('StartMenu'); msi = [Environment]::GetFolderPath('CommonStartMenu') }
$desk = @{ nsis = $desktop; msi = $commonDesktop }
function Refusal($kind, $startCount, $deskCount) {
  $parts = @()
  if ($startCount -ne 1) { $parts += "Expected one $kind Start menu shortcut in $($start[$kind]), found $startCount." }
  if ($deskCount -ne 1) { $parts += "Expected one $kind desktop shortcut in $($desk[$kind]), found $deskCount." }
  "$($parts -join ' ') Found: "
}
$cases = [ordered]@{
  A = @{ kind = 'nsis'; dirs = @((Join-Path $programs 'CellShortcutA'), (Join-Path $programs 'CellShortcutB')); expect = (Refusal nsis 2 0); what = 'NSIS: two Start menu links and no desktop link' }
  B = @{ kind = 'nsis'; dirs = @((Join-Path $programs 'CellShortcutA')); expect = (Refusal nsis 1 0); what = 'NSIS: one Start menu link and no desktop link' }
  C = @{ kind = 'nsis'; dirs = @($desktop, $commonDesktop); expect = (Refusal nsis 0 1); what = 'NSIS: a user and a common desktop link and no Start menu link' }
  D = @{ kind = 'msi'; dirs = @((Join-Path $commonPrograms 'CellShortcutA'), $desktop); expect = (Refusal msi 1 0); what = 'MSI: a common Start menu link and a desktop link only in the user profile' }
  E = @{ kind = 'nsis'; dirs = @((Join-Path $programs 'CellShortcutA'), (Join-Path $desktop 'CellShortcutA')); expect = (Refusal nsis 1 0); what = 'NSIS: a Start menu link and a desktop link in a desktop subfolder' }
  NsisControl = @{ kind = 'nsis'; dirs = @((Join-Path $programs 'CellShortcutA'), $desktop); expect = $null; what = 'NSIS: a user Start menu link and a user desktop link' }
  MsiControl = @{ kind = 'msi'; dirs = @((Join-Path $commonPrograms 'CellShortcutA'), $commonDesktop); expect = $null; what = 'MSI: a common Start menu link and a common desktop link' }
}
$plan = $cases[$Case]
$cell = Join-Path ([IO.Path]::GetTempPath()) ('cell-shortcuts-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $cell | Out-Null
$path = Join-Path $cell 'cotal-desktop.exe'
Copy-Item -LiteralPath (Join-Path $env:WINDIR 'System32\notepad.exe') -Destination $path
$made = @()
$refusal = $null
try {
  foreach ($dir in $plan.dirs) {
    if (!(Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null; $made += $dir }
    [CellLink]::Create((Join-Path $dir 'Cotal.lnk'), $path, 'ai.cotal.desktop')
    $made += (Join-Path $dir 'Cotal.lnk')
  }
  try { $found = @(Shortcuts $path $plan.kind); Write-Output "accepted: $($found -join ', ')" } catch { $refusal = $_.Exception.Message; Write-Output "refused: $refusal" }
} finally {
  [array]::Reverse($made)
  foreach ($item in $made) { if (Test-Path -LiteralPath $item) { Remove-Item -LiteralPath $item -Force } }
  Remove-Item -LiteralPath $cell -Recurse -Force
}
if ($null -eq $plan.expect) {
  if ($refusal) { Write-Output "CASE $Case FAIL: $($plan.what) was refused"; exit 1 }
  Write-Output "CASE $Case PASS: $($plan.what) was accepted"; exit 0
}
if (!$refusal -or !$refusal.StartsWith($plan.expect)) { Write-Output "CASE $Case FAIL: $($plan.what) was not refused with '$($plan.expect)'"; exit 1 }
Write-Output "CASE $Case PASS: $($plan.what) was refused with '$($plan.expect)'"
