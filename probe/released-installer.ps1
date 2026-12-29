param([Parameter(Mandatory = $true)][string]$Setup)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$scope = [System.Windows.Automation.TreeScope]
$ae = [System.Windows.Automation.AutomationElement]
$button = [System.Windows.Automation.ControlType]::Button
$next = New-Object System.Windows.Automation.PropertyCondition($ae::ControlTypeProperty, $button)
$setupProcess = Start-Process -FilePath $Setup -PassThru
$id = New-Object System.Windows.Automation.PropertyCondition($ae::ProcessIdProperty, $setupProcess.Id)
$clock = [Diagnostics.Stopwatch]::StartNew()
$installed = $false
while (!$setupProcess.HasExited -and $clock.Elapsed.TotalSeconds -lt 240) {
    $window = $root.FindFirst($scope::Children, $id)
    if ($window) {
        foreach ($control in $window.FindAll($scope::Descendants, $next)) {
            $caption = $control.Current.Name
            if ($control.Current.IsEnabled -and $caption -match '^(&?Next\s*>?|&?Install|&?Finish|&?Close)$') {
                $pattern = $control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                $pattern.Invoke()
                if ($caption -match 'Install') { $installed = $true }
                break
            }
        }
    }
    Start-Sleep -Milliseconds 300
}
if (!$setupProcess.HasExited) { $setupProcess.Kill(); exit 42 }
if ($setupProcess.ExitCode -ne 0 -or !$installed) { throw 'The installer did not complete through its Install button.' }
Write-Output 'The released setup completed through its window.'
