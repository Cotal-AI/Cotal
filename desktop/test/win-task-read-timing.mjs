import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const execute = promisify(execFile);
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const missingName = `cotal-timing-${randomUUID()}`;

// Measure the same root-folder read as the Manager helper, including process startup.
// The random name is expected to be absent. All operations are read-only.
const script = `
$ErrorActionPreference='Stop'
$sw=[Diagnostics.Stopwatch]::StartNew()
function Report($phase,$data) {
  [Console]::WriteLine((@{phase=$phase;elapsedMs=$sw.ElapsedMilliseconds;data=$data}|ConvertTo-Json -Compress))
}
Report 'script-start' $null
$s=New-Object -ComObject Schedule.Service
Report 'com-created' $null
$s.Connect()
Report 'connected' $null
$folder=$s.GetFolder('\\')
Report 'root-folder' $null
$all=$folder.GetTasks(1)
Report 'enumerated' $all.Count
$matches=@($all | Where-Object {$_.Name -ceq $env:COTAL_TIMING_TASK})
Report 'filtered' $matches.Count
try { $one=$folder.GetTask($env:COTAL_TIMING_TASK); Report 'direct-read' 'present' }
catch { Report 'direct-read' @{message=$_.Exception.Message;hresult=$_.Exception.HResult} }
`;
for (let i = 1; i <= 10; i++) {
  const start = performance.now();
  try {
    const { stdout, stderr } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { ...process.env, COTAL_TIMING_TASK: missingName }, timeout: 60_000, windowsHide: true,
    });
    console.log(JSON.stringify({ sample: i, elapsedMs: Math.round(performance.now() - start), stdout, stderr }));
  } catch (error) {
    console.log(JSON.stringify({ sample: i, elapsedMs: Math.round(performance.now() - start), code: error.code, signal: error.signal, killed: error.killed, stdout: error.stdout, stderr: error.stderr }));
  }
}
