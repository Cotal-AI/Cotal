# What Windows opens for the address that the button uses. Nothing is pressed in it.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
$before = (Get-ItemProperty $key -ErrorAction SilentlyContinue).AllowDevelopmentWithoutDevLicense
Start-Process 'ms-settings:developers'
$names = @()
foreach ($i in 1..40) {
  Start-Sleep -Milliseconds 500
  $all = [System.Windows.Automation.AutomationElement]::RootElement.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)
  $window = $all | Where-Object { $_.Current.Name -eq 'Settings' } | Select-Object -First 1
  if ($window) { $names = $window.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ }; if ($names -match 'Developer Mode') { break } }
}
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen; $m = New-Object System.Drawing.Bitmap $b.Width, $b.Height
[System.Drawing.Graphics]::FromImage($m).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $m.Save("$env:RUNNER_TEMP\page.png")
"windows: $(($all | ForEach-Object { $_.Current.Name }) -join ' ; ')"
"page: $(($names | Select-Object -First 40) -join ' ; ')"
$after = (Get-ItemProperty $key -ErrorAction SilentlyContinue).AllowDevelopmentWithoutDevLicense
"setting before $before after $after"
if (-not ($names -match 'Developer Mode')) { 'BAD  the page with Developer Mode did not open'; exit 1 }
if ($before -ne $after) { 'BAD  opening the page changed the setting'; exit 1 }
'ok   the page with Developer Mode opened and changed nothing'
exit 0
