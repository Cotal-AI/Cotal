# Writes down once a second, while the app updates itself: which program's window is in front, which windows of Cotal and its
# installer are on the screen and in which place, and which of their programs run. It changes nothing on the computer.
param([string]$Out = "$env:TEMP\cotal-update-watch.txt", [int]$Seconds = 420)
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Live {
  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SystemParametersInfo(uint a, uint b, out uint v, uint f);
  public struct R { public int l, t, r, b; }
  public static string Lock() { uint v; return SystemParametersInfo(0x2000, 0, out v, 0) ? v + " ms" : "unread"; }
  static string Name(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); try { return System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch { return "?"; } }
  public static string Front() { var h = GetForegroundWindow(); return h == IntPtr.Zero ? "none" : Name(h); }
  /// Every window that can be seen, from the front to the back. Program names only, no titles.
  public static List<string> Order() {
    var all = new List<string>();
    for (var h = GetTopWindow(IntPtr.Zero); h != IntPtr.Zero; h = GetWindow(h, 2)) {
      R r; int cloaked; if (!IsWindowVisible(h) || !GetWindowRect(h, out r)) continue;
      DwmGetWindowAttribute(h, 14, out cloaked, 4); if (cloaked != 0) continue;
      int w = r.r - r.l, t = r.b - r.t; if (w < 60 || t < 60) continue;
      all.Add(Name(h) + (IsIconic(h) ? " minimized" : " " + w + "x" + t));
    }
    return all;
  }
}
'@
$begin = Get-Date; $last = ''
"start $($begin.ToString('HH:mm:ss')), foreground lock $([Live]::Lock())" | Set-Content $Out
while (((Get-Date) - $begin).TotalSeconds -lt $Seconds) {
  $runs = Get-Process | Where-Object { $_.ProcessName -match '^(cotal|node|nats-server|ns[0-9a-z]+\.tmp)' -or $_.ProcessName -match 'setup' } | ForEach-Object { try { "$($_.ProcessName)#$($_.Id)@$($_.StartTime.ToString('HH:mm:ss'))" } catch { "$($_.ProcessName)#$($_.Id)" } } | Sort-Object
  $now = "front $([Live]::Front()) | windows $([Live]::Order() -join ' > ') | runs $($runs -join ' ')"
  if ($now -ne $last) { "{0,6:n1}s {1}" -f ((Get-Date) - $begin).TotalSeconds, $now | Add-Content $Out; $last = $now }
  Start-Sleep -Milliseconds 700
}
"end $((Get-Date).ToString('HH:mm:ss'))" | Add-Content $Out
