param([string]$Setups)
# How long setup needs from the moment the app starts it until a person sees its window. Each version is new content for this computer the first time.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.IO; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class Gap {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern IntPtr ShellExecuteW(IntPtr owner, string verb, string file, string args, string dir, int show);
  public static string Run(string file, string args, int seconds) {
    string name = Path.GetFileNameWithoutExtension(file); var clock = Stopwatch.StartNew(); long returned = -1, process = -1, any = -1, seen = -1, code = 0; int pid = 0; double cpu = 0;
    var starter = new Thread(() => { code = ShellExecuteW(IntPtr.Zero, "open", file, args, null, 5).ToInt64(); returned = clock.ElapsedMilliseconds; });
    starter.SetApartmentState(ApartmentState.STA); starter.Start();
    while (clock.Elapsed.TotalSeconds < seconds && seen < 0) {
      if (pid == 0) { var found = Process.GetProcessesByName(name); if (found.Length > 0) { pid = found[0].Id; process = clock.ElapsedMilliseconds; } }
      if (pid != 0) EnumWindows((window, data) => { int owner; GetWindowThreadProcessId(window, out owner); if (owner == pid) { if (any < 0) any = clock.ElapsedMilliseconds; if (seen < 0 && IsWindowVisible(window)) seen = clock.ElapsedMilliseconds; } return true; }, IntPtr.Zero);
      Thread.Sleep(5);
    }
    starter.Join(20000);
    try { cpu = Process.GetProcessById(pid).TotalProcessorTime.TotalMilliseconds; } catch { }
    return "call back " + returned + " ms, process " + process + " ms, first window " + any + " ms, visible " + seen + " ms, processor time " + cpu + " ms, code " + code;
  }
}
'@
$s = Get-MpComputerStatus; Write-Host "RESULT real-time $($s.RealTimeProtectionEnabled), mode $($s.AMRunningMode)"
function Once([string]$Version, [string]$How) {
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Setups "Cotal_$($Version)_x64-setup.exe"))
    $dir = New-Item -ItemType Directory (Join-Path $env:TEMP "Cotal-$Version-updater-$([guid]::NewGuid().ToString('N').Substring(0,6))"); $file = Join-Path $dir "Cotal-$Version-installer.exe"
    $clock = [Diagnostics.Stopwatch]::StartNew(); [IO.File]::WriteAllBytes($file, $bytes); $wrote = $clock.ElapsedMilliseconds; $look = ''
    if ($How -eq 'read first') { $clock.Restart(); [void][IO.File]::ReadAllBytes($file); $look = ", read it in $($clock.ElapsedMilliseconds) ms" }
    if ($How -eq 'two seconds first') { Start-Sleep 2 }
    $said = [Gap]::Run($file, '/P /UPDATE', 60)
    Write-Host "RESULT $Version, $($How): wrote it in $wrote ms$look; $said"
    & taskkill.exe /F /T /IM "Cotal-$Version-installer.exe" 2>&1 | Out-Null
    Start-Sleep 3; Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$env:TEMP*" } | Stop-Process -Force -ErrorAction SilentlyContinue
}
Once '0.245.0' 'at once'
Once '0.245.0' 'at once, the same again'
Once '0.244.0' 'at once'
Once '0.243.1' 'read first'
Once '0.242.0' 'read first'
Once '0.240.0' 'two seconds first'
Once '0.239.1' 'at once'
Once '0.239.1' 'at once, the same again'
