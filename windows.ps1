param([Parameter(Mandatory = $true)][string]$Out, [int]$Seconds = 400)
# Every window a person could see while an update runs: which, where, in front or not, and a picture every three seconds.
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Seen {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  static string Text(IntPtr window) { var text = new StringBuilder(512); GetWindowText(window, text, 512); return text.ToString().Replace("&", "").Trim(); }
  static string Name(int id) { try { return System.Diagnostics.Process.GetProcessById(id).ProcessName; } catch { return "gone"; } }
  public static string[] All() {
    var rows = new List<string>(); IntPtr front = GetForegroundWindow();
    EnumWindows((window, data) => {
      int owner; GetWindowThreadProcessId(window, out owner); string name = Name(owner);
      if (!name.StartsWith("Cotal", StringComparison.OrdinalIgnoreCase) && !name.StartsWith("cotal", StringComparison.OrdinalIgnoreCase)) return true;
      var kind = new StringBuilder(256); GetClassName(window, kind, 256); Rect r; GetWindowRect(window, out r);
      if (r.Right - r.Left < 40 || r.Bottom - r.Top < 40) return true;
      var words = new List<string>();
      if (kind.ToString() == "#32770") EnumChildWindows(window, (child, none) => { if (IsWindowVisible(child)) { string text = Text(child); if (text.Length > 0 && !words.Contains(text)) words.Add(text); } return true; }, IntPtr.Zero);
      rows.Add(name + " | " + kind + " | \"" + Text(window) + "\" | " + (IsWindowVisible(window) ? "shown" : "hidden") + (IsIconic(window) ? ", minimized" : "") + (window == front ? ", in front" : "") + " | " + r.Left + "," + r.Top + " " + (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + (words.Count > 0 ? " | " + String.Join(" / ", words) : ""));
      return true; }, IntPtr.Zero);
    return rows.ToArray();
  }
}
'@
$log = Join-Path $Out 'windows.txt'; $clock = [Diagnostics.Stopwatch]::StartNew(); $last = @{}; $next = 0; $shot = 0
Add-Content $log "began $([DateTime]::UtcNow.ToString('HH:mm:ss.fff'))"
while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    $now = @{}; foreach ($row in [Seen]::All()) { $now[$row] = $true }
    foreach ($row in $now.Keys) { if (!$last.ContainsKey($row)) { Add-Content $log "+ $([DateTime]::UtcNow.ToString('HH:mm:ss.fff')) $row" } }
    foreach ($row in $last.Keys) { if (!$now.ContainsKey($row)) { Add-Content $log "- $([DateTime]::UtcNow.ToString('HH:mm:ss.fff')) $row" } }
    $last = $now
    if ($clock.Elapsed.TotalSeconds -ge $next) {
        $next += 3; $shot++
        try {
            $area = [System.Windows.Forms.SystemInformation]::VirtualScreen; $bitmap = New-Object System.Drawing.Bitmap $area.Width, $area.Height
            $draw = [System.Drawing.Graphics]::FromImage($bitmap); $draw.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
            $bitmap.Save((Join-Path $Out ('{0:000}-{1}.png' -f $shot, [DateTime]::UtcNow.ToString('HHmmss')))); $draw.Dispose(); $bitmap.Dispose()
        } catch { Add-Content $log "no picture: $($_.Exception.Message)" }
    }
    Start-Sleep -Milliseconds 200
}
