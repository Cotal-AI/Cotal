# Writes down twice a second, while Cotal's setup runs: how much the Node that setup brings along has read, how long it has used the
# processor, and how long Microsoft Defender has. It changes nothing on the computer and writes one text file.
param([string]$Out = "$env:TEMP\cotal-finish-watch.txt", [int]$Seconds = 420)
$begin = Get-Date
"start $($begin.ToString('HH:mm:ss')), processors $env:NUMBER_OF_PROCESSORS" | Set-Content $Out
$last = ''
while (((Get-Date) - $begin).TotalSeconds -lt $Seconds) {
  $all = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' or Name='powershell.exe'" -ErrorAction SilentlyContinue)
  $setup = @($all | Where-Object { $_.Name -eq 'node.exe' -and $_.ExecutablePath -match '\\ns[0-9a-z]+\.tmp\\node\.exe$' })
  $rows = foreach ($p in $setup) {
    $children = @($all | Where-Object { $_.Name -eq 'powershell.exe' -and $_.ParentProcessId -eq $p.ProcessId }).Count
    'node#{0} started {1} read {3:n1} MB in {2} reads, processor {4:n1}s powershell {5}' -f $p.ProcessId, $p.CreationDate.ToString('HH:mm:ss'), $p.ReadOperationCount, ($p.ReadTransferCount / 1MB), (($p.KernelModeTime + $p.UserModeTime) / 1e7), $children
  }
  $defender = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "Name='MsMpEng'" -ErrorAction SilentlyContinue | Select-Object -First 1
  $text = if ($rows) { $rows -join '; ' } else { 'no node of the setup' }
  if ($rows -or $text -ne $last) {
    $used = if ($defender) { '{0:n1}s' -f ($defender.PercentProcessorTime / 1e7) } else { 'not seen' }
    '{0} {1,6:n1}s {2} | Defender {3}' -f (Get-Date).ToString('HH:mm:ss'), ((Get-Date) - $begin).TotalSeconds, $text, $used | Add-Content $Out
    $last = $text
  }
  Start-Sleep -Milliseconds 350
}
"end $((Get-Date).ToString('HH:mm:ss'))" | Add-Content $Out
