/**
 * Which pi installation a program belongs to. A program is either inside a pi package (an install by npm or any
 * unpacked copy), or the launcher of pi's default install: `<agent>/bin/pi`, a script that reads
 * `<agent>/install/current-version` and runs `releases/<version>/node_modules/.bin/pi`. For the launcher the
 * release is read the way the launcher selects it, after the install's marker and the version file have been
 * checked, and the library is the one the verified release package resolves, never one from a folder above it.
 * Anything that cannot be checked gives one fixed reason, never a guess.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_AI = "@earendil-works/pi-ai";
/** What a release name may be: it becomes a folder name, so it holds no separator and does not start with a dot. */
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export const NO_PACKAGE = "the pi program is not inside an installed pi package";
export const UNCONFIRMED = "Cotal couldn't confirm which pi installation supplied the models";

/** `entry` is the library file to load, absent when the install has none to load. `stamp` names the selection a launcher made, so a later
 *  read can tell whether the launcher still selects it. */
export type PiInstall = { readonly entry: string | undefined; readonly stamp: string | undefined } | { readonly why: string };

const realOf = (path: string): string | undefined => {
  try { return realpathSync(path); } catch { return undefined; }
};
/** PATHEXT may make Windows find `pi.cmd` as `pi.CMD`, which names the same file. */
const sameFile = (a: string | undefined, b: string): boolean => a === b || (process.platform === "win32" && a?.toLowerCase() === b.toLowerCase());
const inside = (root: string, path: string): boolean => path.startsWith(root + sep);

function manifest(dir: string, name: string): Record<string, unknown> | undefined {
  try {
    const found = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    return found.name === name ? found : undefined;
  } catch { return undefined; }
}

/** The entry file a package's `exports["."]` names for `import`, which is how pi loads it. */
function importEntry(dir: string): string | undefined {
  const root = (manifest(dir, PI_AI)?.exports as Record<string, unknown> | undefined)?.["."];
  const entry = typeof root === "string" ? root : (root as { import?: unknown } | undefined)?.import;
  const file = typeof entry === "string" ? join(dir, entry) : undefined;
  return file && existsSync(file) ? file : undefined;
}

/** The pi package that holds the program, once links are followed. */
function packageAbove(real: string): string | undefined {
  for (let at = dirname(real); ; ) {
    if (manifest(at, PI_PACKAGE)) return at;
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/** The pi-ai package a pi install resolves, found the way Node resolves it from that install. */
function libraryAbove(from: string): string | undefined {
  for (let at = from; ; ) {
    for (const candidate of [join(at, "node_modules", PI_AI), ...(basename(at) === "node_modules" ? [join(at, PI_AI)] : [])]) {
      if (manifest(candidate, PI_AI)) return candidate;
    }
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

function selectPlain(real: string): PiInstall {
  const pkg = packageAbove(real);
  if (!pkg) return { why: NO_PACKAGE };
  const library = libraryAbove(pkg);
  return { entry: library && importEntry(library), stamp: undefined };
}

/** The install folder beside a program at `<agent>/bin/<name>`, when one is there: such a program claims the default layout. */
function claimedInstall(real: string): string | undefined {
  const bin = dirname(real);
  const install = join(dirname(bin), "install");
  return basename(bin) === "bin" && existsSync(install) ? install : undefined;
}

/** Whether the install's marker is the one this reader understands and names this launcher as its entry. The installer records the PATH entry:
 *  a `script` when that entry is the launcher itself, a `symlink` when it is a link to the launcher in another folder. Either way the entry
 *  has to resolve to this launcher, and a `symlink` has to be a link. */
function markerHolds(install: string, launcher: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(install, "managed-install.json"), "utf8")) as Record<string, unknown>;
    const entry = marker.entrypoint as { type?: unknown; path?: unknown } | undefined;
    if (marker.kind !== "pi-managed-install" || marker.schemaVersion !== 1 || marker.layout !== "releases-v1") return false;
    if ((entry?.type !== "script" && entry?.type !== "symlink") || typeof entry.path !== "string" || !sameFile(realOf(entry.path), launcher)) return false;
    return entry.type === "script" || lstatSync(entry.path).isSymbolicLink();
  } catch { return false; }
}

/** The release the version file names: its first line, without a line ending, when every character is one a release name may hold. */
function selectedVersion(install: string): string | undefined {
  try {
    const first = readFileSync(join(install, "current-version"), "utf8").split("\n", 1)[0]!.replace(/\r$/, "");
    return VERSION.test(first) ? first : undefined;
  } catch { return undefined; }
}

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile(); } catch { return false; }
};

/** The `.bin/pi` link of a release, which the Unix launcher runs. `absent` when there is none, `broken` when it leads nowhere. */
function releaseLink(release: string): { real: string } | "absent" | "broken" {
  const link = join(release, "node_modules", ".bin", "pi");
  try { lstatSync(link); } catch { return "absent"; }
  const real = realOf(link);
  return real === undefined ? "broken" : { real };
}

/** The release's pi package, as laid out inside the release folder, once its folder, package, version and bin target all agree with the
 *  version file and with each other. The bin the package names has to be a file inside the package. A Unix launcher runs the release's `.bin/pi`
 *  link, which has to lead to that same file. A `.cmd` launcher runs the package's bin file itself, and npm leaves wrapper files in `.bin` that
 *  it never runs, so the `.bin/pi.cmd` file is the layout's evidence and is neither read nor run, and no wrapper is compared with the bin file.
 *  The paths stay as the release lays them out, since a release may link its packages from elsewhere. */
function releasePackage(install: string, version: string, launcher: string): { pkg: string; release: string; program: string } | undefined {
  const release = join(install, "releases", version);
  const releases = realOf(join(install, "releases"));
  const realRelease = realOf(release);
  if (!releases || !realRelease || !inside(releases, realRelease)) return undefined;
  const pkg = join(release, "node_modules", PI_PACKAGE);
  const found = manifest(pkg, PI_PACKAGE);
  const bin = found?.bin;
  const target = typeof bin === "string" ? bin : (bin as { pi?: unknown } | undefined)?.pi;
  const realPkg = realOf(pkg);
  const file = typeof target === "string" ? realOf(join(pkg, target)) : undefined;
  if (found?.version !== version || !realPkg || !file || !inside(realPkg, file) || !isFile(file)) return undefined;
  if (launcher.toLowerCase().endsWith(".cmd")) return isFile(join(release, "node_modules", ".bin", "pi.cmd")) ? { pkg, release, program: file } : undefined;
  const link = releaseLink(release);
  if (typeof link !== "object" || link.real !== file) return undefined;
  return { pkg, release, program: file };
}

/** Resolve the official Windows launcher without running its intermediate Node process. */
export function managedWindowsPi(bin: string, platform = process.platform): { install: string; program: string } | undefined {
  if (platform !== "win32" || !bin.toLowerCase().endsWith(".cmd")) return undefined;
  const launcher = realOf(bin);
  const folder = dirname(launcher ?? bin), install = join(dirname(folder), "install");
  // Another package manager may also keep `bin` beside `install`. Only Pi's own installer leaves its record or its launcher script there.
  if (basename(folder) !== "bin" || !(isFile(join(install, "managed-install.json")) || isFile(join(folder, "pi-launcher.js")))) return undefined;
  const release = launcher && verifiedRelease(launcher, install);
  if (!release || !/\.[cm]?js$/i.test(release.program))
    throw new Error("Cotal couldn't verify the managed Pi installation. Repair or reinstall Pi with its official Windows installer, then start the agent again.");
  return { install, program: release.program };
}

/** How Cotal runs Pi itself for a short question. The official Windows launcher is a command file, which a program can't start without a
 *  shell, so the release it selects runs directly. */
export function piCommand(bin: string, env: Record<string, string>): { command: string; args: string[]; env: Record<string, string> } {
  const managed = managedWindowsPi(bin);
  return managed ? { command: process.execPath, args: [managed.program], env: { ...env, PI_MANAGED_INSTALL_ROOT: managed.install } } : { command: bin, args: [], env };
}

/** The library the release's package resolves: its own `node_modules` or the release's, and no folder above the release. */
function releaseLibrary(pkg: string, release: string): string | undefined {
  return [join(pkg, "node_modules", PI_AI), join(release, "node_modules", PI_AI)].find(candidate => manifest(candidate, PI_AI));
}

function verifiedRelease(launcher: string, install: string) {
  const version = markerHolds(install, launcher) ? selectedVersion(install) : undefined;
  const release = version === undefined ? undefined : releasePackage(install, version, launcher);
  return version && release ? { ...release, version } : undefined;
}

function selectManaged(launcher: string, install: string): PiInstall {
  const release = verifiedRelease(launcher, install);
  const library = release && releaseLibrary(release.pkg, release.release);
  if (!release || !library) return { why: UNCONFIRMED };
  return { entry: importEntry(library), stamp: `${launcher}\n${release.version}\n${release.pkg}` };
}

/** The installation `bin` belongs to, read once. A launcher's answer is a snapshot: the launcher can select another release later, so a
 *  caller that needs the answer to hold compares `stamp` with a second read. */
export function selectPiInstall(bin: string): PiInstall {
  const real = realOf(bin);
  if (!real) return { why: NO_PACKAGE };
  const install = claimedInstall(real);
  return install ? selectManaged(real, install) : selectPlain(real);
}
