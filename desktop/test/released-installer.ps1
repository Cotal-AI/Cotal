param([Parameter(Mandatory = $true)][string]$Setup, [string]$Pictures = $env:TEMP)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Setup {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
  public static string Text(IntPtr window) { var text = new StringBuilder(512); GetWindowText(window, text, 512); return text.ToString().Replace("&", ""); }
  public static IntPtr Window(int process) { IntPtr found = IntPtr.Zero; EnumWindows((window, data) => { int owner; GetWindowThreadProcessId(window, out owner); if (owner == process && IsWindowVisible(window) && Text(window).Length > 0) { found = window; return false; } return true; }, IntPtr.Zero); return found; }
  public static void Click(IntPtr control) { Rect r; GetWindowRect(control, out r); SetCursorPos((r.Left + r.Right) / 2, (r.Top + r.Bottom) / 2); System.Threading.Thread.Sleep(80); mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero); }
}
'@
$script:shot = 0
function Picture($name) {
    $area = [System.Windows.Forms.SystemInformation]::VirtualScreen; $bitmap = New-Object System.Drawing.Bitmap $area.Width, $area.Height
    $draw = [System.Drawing.Graphics]::FromImage($bitmap)
    try { $draw.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size); $script:shot++; $bitmap.Save((Join-Path $Pictures ('{0:00}-{1}.png' -f $script:shot, $name))) } catch { Write-Output "info no picture: $($_.Exception.Message)" } finally { $draw.Dispose(); $bitmap.Dispose() }
}
$clock = [Diagnostics.Stopwatch]::StartNew()
$child = Start-Process -FilePath $Setup -PassThru; $null = $child.Handle
$installed = $false; $said = ''
while (!$child.HasExited -and $clock.Elapsed.TotalSeconds -lt 180) {
    $window = [Setup]::Window($child.Id)
    if ($window -ne [IntPtr]::Zero) {
        $button = [Setup]::GetDlgItem($window, 1); $text = [Setup]::Text($button); $ready = [Setup]::IsWindowVisible($button) -and [Setup]::IsWindowEnabled($button)
        $now = "$([Setup]::Text($window)) | $text | $(if ($ready) { 'can be pressed' } else { 'waits' })"
        if ($now -ne $said) { Write-Output "row t=$([math]::Round($clock.Elapsed.TotalSeconds,1)) $now"; $said = $now }
        if ($ready -and $text) {
            Start-Sleep -Milliseconds 400; Picture ($text -replace '[^A-Za-z]', '')
            [void][Setup]::SetForegroundWindow($window); [Setup]::Click($button)
            Write-Output "row t=$([math]::Round($clock.Elapsed.TotalSeconds,1)) clicked $text"
            if ($text -match 'Install') { $installed = $true }
            $said = ''; Start-Sleep -Milliseconds 800
        }
    }
    Start-Sleep -Milliseconds 200
}
$seconds = [math]::Round($clock.Elapsed.TotalSeconds, 1)
if (!$child.HasExited) { Picture 'stuck'; $child.Kill(); Write-Output "BAD  the setup did not end within 180 s"; exit 42 }
Picture 'after'
if ($child.ExitCode -ne 0) { Write-Output "BAD  the setup ended with $($child.ExitCode)"; exit 1 }
if (!$installed) { Write-Output 'BAD  the setup ended without its Install button'; exit 1 }
Write-Output "ok   the setup went through with clicks in its window in $seconds s"
# The setup starts the app itself. Without the trial's port in it, the trial can't read that window, so it closes it the way the uninstaller does and opens it again.
$port = $false
for ($i = 0; $i -lt 40 -and !$port; $i++) { $port = [bool](Get-NetTCPConnection -State Listen -LocalPort 9333 -ErrorAction SilentlyContinue); if (!$port) { Start-Sleep -Milliseconds 250 } }
$app = Get-Process cotal-desktop -ErrorAction SilentlyContinue | Select-Object -First 1
Write-Output "info the setup started the app: $([bool]$app), readable window: $port"
if ($app -and !$port) { $close = Start-Process -FilePath $app.Path -ArgumentList '--close-app' -PassThru; $null = $close.Handle; [void]$close.WaitForExit(60000); Write-Output "info closed it with exit $($close.ExitCode)" }
