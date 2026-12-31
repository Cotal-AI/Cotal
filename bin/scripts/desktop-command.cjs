// npm runs this before writing its shims, and rolls back an unsuccessful global install.
// On a computer that has the Cotal app, a global install is refused: the app brings the cotal command. On Linux only a first install is, so an npm
// copy that is already there can still be updated.
const { lstatSync, readdirSync } = require("node:fs");
const { dirname, isAbsolute, join } = require("node:path");

const MESSAGE = "The cotal command already comes from the Cotal app. Nothing else is needed. If you meant to update it, the Cotal app updates it.";
const LINUX_MESSAGE = "The cotal command already comes from the Cotal app. Nothing else is needed.";

const isFile = path => { try { return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; } };

/** Whether the Cotal app's Linux package is installed under `root`: its runtime marker and its cotal command. A folder that can't be read is not "installed". */
function appInstalledOnLinux(root = "/usr/lib/Cotal") {
  try { return isFile(join(root, "runtime", "desktop-runtime.json")) && isFile(join(root, "bin", "cotal")); }
  catch { return false; }
}

/** Whether npm is replacing a package that was there: while it does, the old copy stands beside the new folder as `.cotal-ai-<8 alphanumeric characters>`. Where the
 *  folder can't be read this says yes, so nothing is refused that can't be told. */
function replacingPackage(packageRoot) {
  try {
    return readdirSync(dirname(packageRoot), { withFileTypes: true }).some(entry => entry.isDirectory() && /^\.cotal-ai-[A-Za-z0-9]{8}$/.test(entry.name));
  } catch { return true; }
}

/** What to tell the person, or undefined when the install may go on. */
function refusal({ platform = process.platform, global = process.env.npm_config_global === "true", appRoot, packageRoot = join(__dirname, ".."), windowsAppInstalled } = {}) {
  if (!global) return undefined;
  if (platform === "linux") return appInstalledOnLinux(appRoot) && !replacingPackage(packageRoot) ? LINUX_MESSAGE : undefined;
  if (platform !== "win32") return undefined;
  return (windowsAppInstalled ?? windowsApp)() ? MESSAGE : undefined;
}

function windowsApp() {
  const { spawnSync } = require("node:child_process");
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
  return JSON.parse(checked.stdout).some(dir => isAbsolute(dir) &&
    isFile(join(dir, "cotal-desktop.exe")) && isFile(join(dir, "runtime", "desktop-runtime.json")) &&
    isFile(join(dir, "bin", "cotal.cmd")));
}

module.exports = { refusal };

if (require.main === module) {
  const said = refusal();
  if (said) {
    console.error(said);
    process.exitCode = 1;
  }
}
