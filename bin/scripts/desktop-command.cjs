// npm runs this before writing its shims, and rolls back an unsuccessful global install.
if (process.platform !== "win32" || process.env.npm_config_global !== "true") return;

const { spawnSync } = require("node:child_process");
const { lstatSync } = require("node:fs");
const { isAbsolute, join } = require("node:path");

// The NSIS installer records the unnamed value and MSI records InstallDir. Read both registry
// views so the npm host's architecture does not decide which app registrations it can see.
const system = process.env.SystemRoot;
if (!system || !isAbsolute(system)) throw new Error("Cotal could not locate the Windows system registry.");
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$paths = @()
foreach ($view in 'Registry64', 'Registry32') {
  $user = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', $view)
  try {
    $key = $user.OpenSubKey('Software\Cotal\Cotal')
    if ($key) {
      try { $paths += @($key.GetValue(''), $key.GetValue('InstallDir')) | Where-Object { $_ -is [string] -and $_ } }
      finally { $key.Dispose() }
    }
  } finally { $user.Dispose() }
}
ConvertTo-Json -Compress -InputObject $paths
`;
// npm has just unpacked the package when this runs, so the machine is busy and PowerShell starts slowly.
// A 5 s limit failed the install there; the read itself takes a fraction of a second on an idle machine.
const checked = spawnSync(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024, windowsHide: true });
if (checked.error || checked.status !== 0) throw new Error("Cotal could not check for the installed Cotal app.");
const isFile = path => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
const installed = JSON.parse(checked.stdout).some(dir => isAbsolute(dir) &&
  isFile(join(dir, "cotal-desktop.exe")) && isFile(join(dir, "runtime", "desktop-runtime.json")) &&
  isFile(join(dir, "bin", "cotal.cmd")));
if (installed) {
  console.error("The cotal command already comes from the Cotal app. Nothing else is needed. If you meant to update it, the Cotal app updates it.");
  process.exitCode = 1;
}
