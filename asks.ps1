param([string]$Setup)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$ae = [Windows.Automation.AutomationElement]
Add-Type -Namespace Win -Name Api -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h); [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder t, int n);'
function Kind($e) { $t = New-Object Text.StringBuilder 64; [void][Win.Api]::GetClassName([IntPtr]$e.Current.NativeWindowHandle, $t, 64); $t.ToString() }
New-Item -ItemType Directory -Force pics | Out-Null
function Picture($name) {
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $m = New-Object Drawing.Bitmap $b.Width, $b.Height
  $g = [Drawing.Graphics]::FromImage($m); $g.CopyFromScreen(0, 0, 0, 0, $m.Size); $m.Save("$pwd\pics\$name.png"); $g.Dispose(); $m.Dispose()
}
# Everything on the desktop that is the setup's own, by its process or by its title.
function SetupWindows([int]$id) { @($ae::RootElement.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.ProcessId -eq $id -or $_.Current.Name -match '^Cotal (Setup|Installer)' }) }
function Texts($w) { @($w.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { "$($_.Current.ControlType.ProgrammaticName.Replace('ControlType.','')): $($_.Current.Name)" }) }
# This desktop names the setup's own controls and calls all of them panes, so a button is known by its window class and pressed by its handle.
function Button($w, $pattern) { $w.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.IsEnabled -and $_.Current.Name -match $pattern -and (Kind $_) -eq 'Button' } | Select-Object -First 1 }
# A button's own click message does nothing in a dialog that is not in front, so its dialog gets the command that a click sends (WM_COMMAND).
function Press($b) { $h = [IntPtr]$b.Current.NativeWindowHandle; [void][Win.Api]::PostMessage([Win.Api]::GetParent($h), 0x0111, [IntPtr][Win.Api]::GetDlgCtrlID($h), $h) }

$p = Start-Process $Setup -ArgumentList '/S' -PassThru; if (-not $p.WaitForExit(300000)) { throw 'the first install did not end' }
"installed: exit $($p.ExitCode)"
$app = "$env:LOCALAPPDATA\Cotal\cotal-desktop.exe"
if (-not (Test-Path $app)) { throw "no app at $app" }
if (-not (Get-Process cotal-desktop -ErrorAction SilentlyContinue)) { Start-Process $app }
Start-Sleep 12
"Cotal runs: $(@(Get-Process cotal-desktop).Count) process(es)"

foreach ($answer in 'Cancel', 'OK') {
  "== answer $answer"
  $s = Start-Process $Setup -PassThru
  $asked = $false; $until = (Get-Date).AddMinutes(6); $step = 0; $told = Get-Date '2000-01-01'
  while ((Get-Date) -lt $until -and -not $s.HasExited) {
    Start-Sleep -Milliseconds 700
    # The question is a window of its own, or a child of the wizard.
    $own = @(SetupWindows $s.Id)
    if (((Get-Date) - $told).TotalSeconds -gt 20) { $told = Get-Date; "  $($own.Count) window(s) of setup $($s.Id):"; foreach ($one in $own) { "    [$($one.Current.ProcessId)] $($one.Current.Name)"; Texts $one | ForEach-Object { "      $_" } } }
    $all = @($own) + @($own | ForEach-Object { $_.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) } | Where-Object { (Kind $_) -eq '#32770' })
    $box = $all | Where-Object { $_ -and ((Texts $_) -join "`n") -match 'running' -and (Button $_ '^OK$') -and (Button $_ '^Cancel$') } | Select-Object -First 1
    if ($box -and -not $asked) {
      $asked = $true; Picture "asked-$answer"; Texts $box | ForEach-Object { "  $_" }
      Press (Button $box "^$answer$"); Start-Sleep 3; Picture "after-$answer"; continue
    }
    $w = $own | Where-Object { Button $_ '^(&?Next.*|&?Install|&?Finish|&?Close)$' } | Select-Object -First 1
    if (-not $w) { $w = $own | Select-Object -First 1 }; if (-not $w) { continue }
    if ($asked -and $answer -eq 'Cancel') { Start-Sleep 5; Picture 'cancelled'; Texts $w | ForEach-Object { "  $_" }; "  Cotal still runs: $(@(Get-Process cotal-desktop -ErrorAction SilentlyContinue).Count)"; Stop-Process -Id $s.Id -Force; break }
    $b = Button $w '^(&?Next.*|&?Install|&?Finish|&?Close)$'
    if ($b) { $step++; Picture "$answer-step-$step"; if ($step -gt 40) { throw 'the wizard does not go on' }; "  press $($b.Current.Name)"; if ($b.Current.Name -match 'Finish|Close') { Picture 'finished'; Texts $w | ForEach-Object { "  $_" } }; Press $b; Start-Sleep 2 }
  }
  if (-not $asked) { Picture "not-asked-$answer"; throw "setup did not ask ($answer)" }
}
"ok   setup asked twice"
exit 0
