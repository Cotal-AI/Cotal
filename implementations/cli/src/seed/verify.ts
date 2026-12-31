import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { SEEDED_EXTENSIONS, extensionPackageDir, extensionsDir, hostPackageDir, installedExtensionPackage, isExtensionPathSpec, isReleaseExtension, loadExtensionsManifest, resolveExtensionEntry, type InstalledExtension } from "@cotal-ai/workspace";
import { cliPackageRoot, seedStorePath, shippedSourceDir } from "./paths.js";
import { sharedPlacements, type SharedPlacement } from "./shared.js";
import { lockedPlatforms } from "./libc.generated.js";

/** Check the links installed by the peer binder without changing the extension tree. */
export function seededPeerLinksCurrent(pkg: string): boolean {
  const installed = installedExtensionPackage(pkg);
  return installed !== undefined && Object.keys(installed.peerDependencies ?? {}).every(peer =>
    !peer.startsWith("@cotal-ai/") ||
    realpathSync(join(extensionPackageDir(pkg), "node_modules", peer)) === realpathSync(hostPackageDir(peer)));
}

/** Check recovery candidates independently: one torn built-in is not evidence against its siblings. */
export function recoverableSeedCopy(): (name: string, generation: string, entry?: InstalledExtension) => boolean {
  const prefix = extensionsDir();
  const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map(({ pkg }) => pkg));
  let deps: Record<string, string> | undefined;
  try {
    if (builtInLockDiffers(builtIns, true) !== undefined) return () => false;
    deps = JSON.parse(readFileSync(join(prefix, "package.json"), "utf8")).dependencies;
  } catch {
    return () => false;
  }
  return (name, generation, entry) => {
    const pkg = SEEDED_EXTENSIONS[name].pkg;
    const spec = seedStorePath(generation, name);
    const npmSpec = deps?.[pkg];
    try {
      return typeof npmSpec === "string" && npmSpec.startsWith("file:") && resolve(prefix, npmSpec.slice(5)) === spec &&
        seededInstallDiffers(name, generation, entry ?? { pkg, version: generation, spec, source: "seeded", commands: [] }) === undefined &&
        seededPeerLinksCurrent(pkg);
    } catch {
      return false;
    }
  };
}

const claudeTypesDir = join(".claude-plugin", "types");

/** Claude writes editor metadata here at launch. The plugin manifest, hooks and Node entry points
 * live outside this directory. The caller still verifies shipped files and rejects all symlinks. */
function isGeneratedClaudeMetadata(file: string): boolean {
  return file === "tsconfig.json" || file === join(claudeTypesDir, ".gitignore") ||
    (file.startsWith(claudeTypesDir + sep) && /(?:\.d\.[cm]?ts|\.json)$/.test(file));
}

function npmPackFileList(sourceDir: string): string[] | string {
  const [cmd, args] = process.platform === "win32"
    ? [process.execPath, [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), "pack", "--dry-run", "--json", "--ignore-scripts", "--logs-max=0", "--update-notifier=false"]]
    : ["npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--logs-max=0", "--update-notifier=false"]];
  const res = spawnSync(cmd, args, {
    cwd: sourceDir,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return `cannot read npm pack file list (${res.error?.message ?? `exit ${String(res.status)}`})`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (e) {
    return `npm pack --dry-run --json returned invalid JSON: ${(e as Error).message}`;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    return "npm pack --dry-run --json did not return one package entry";
  }
  const files = (parsed[0] as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files) || files.length === 0) {
    return "npm pack --dry-run --json returned no files";
  }
  const out: string[] = [];
  for (const item of files) {
    const rel = (item as { path?: unknown } | null)?.path;
    if (typeof rel !== "string" || rel.length === 0 || isAbsolute(rel)) return "npm pack --dry-run --json returned an invalid file path";
    const segments = rel.split("/");
    if (segments.some((part) => part === "" || part === "." || part === "..")) return `npm pack --dry-run --json returned an unsafe path ${rel}`;
    const normalized = join(...segments);
    const stat = lstatSync(join(sourceDir, normalized), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) return `contains a non-regular entry at ${normalized}`;
    out.push(normalized);
  }
  return out.sort();
}

/**
 * Why `cotal update` still has to reinstall a seeded built-in that is recorded at this generation, or
 * undefined when its installed copy is proven to be the payload this binary ships.
 *
 * The proof is byte for byte, read from disk now: the shipped payload, the seed-store copy the
 * manifest spec names, and the installed package hold the same files with the same contents, the
 * installed package is a real directory inside the extensions prefix rather than a link out of it,
 * and the entry is the seeded one at this generation. Any doubt is a reason, and a reason runs the
 * ordinary reinstall; nothing here repairs, and nothing is skipped on a guess.
 */
export function seededInstallDiffers(name: string, generation: string, entry: InstalledExtension): string | undefined {
  const pkg = SEEDED_EXTENSIONS[name].pkg;
  const store = seedStorePath(generation, name);
  if (entry.source !== "seeded") return "the installed entry is operator-managed";
  if (entry.version !== generation) return `recorded at ${entry.version}, not ${generation}`;
  if (typeof entry.spec !== "string") return "the seed store spec is not recorded";
  if (resolve(entry.spec) !== store) return `recorded spec ${entry.spec} is not this generation's store payload`;
  const installed = extensionPackageDir(pkg);
  let kind: ReturnType<typeof lstatSync>;
  try {
    kind = lstatSync(installed);
  } catch {
    return "not installed on disk";
  }
  if (kind.isSymbolicLink()) return "installed as a link, not a copy";
  if (!kind.isDirectory()) return "the installed path is not a directory";
  if (!realpathSync(installed).startsWith(realpathSync(extensionsDir()) + sep)) return "the installed copy resolves outside the extensions prefix";
  const sourceDir = shippedSourceDir(name);
  const packedDir = join(cliPackageRoot(), "seeded-connectors", name);
  const checkoutPacked = resolve(sourceDir) !== resolve(packedDir);
  const own = checkoutPacked ? npmPackFileList(sourceDir) : payloadFiles(sourceDir);
  if (typeof own === "string") return `the shipped payload ${own}`;
  // A published payload's docs data ships once in the shared directory; each copy is compared with that.
  let shared: SharedPlacement[];
  try {
    shared = sharedPlacements(name, sourceDir);
  } catch (e) {
    return (e as Error).message;
  }
  const sources = new Map(own.map((file) => [file, join(sourceDir, file)]));
  for (const { rel, source } of shared) {
    const file = join(...rel.split("/"));
    if (sources.has(file)) return `the shipped payload holds ${file} and also ships it shared`;
    sources.set(file, source);
  }
  const files = [...sources.keys()].sort();
  for (const [copy, label] of [[store, "the seed store copy"], [installed, "the installed copy"]] as const) {
    const listed = payloadFiles(copy);
    if (typeof listed === "string") return `${label} ${listed}`;
    // The checkout store is staged before npm selects the package's published files.
    const have = (copy === store && checkoutPacked ? listed.filter(file => sources.has(file)) : name === "claude" && copy === installed
      ? listed.filter(file => sources.has(file) || !isGeneratedClaudeMetadata(file))
      : listed).sort();
    if (have.length !== files.length) return `${label} holds ${have.length} files, the shipped payload ${files.length}`;
    for (let i = 0; i < files.length; i++) {
      if (have[i] !== files[i]) return `${label} has ${have[i]} where the shipped payload has ${files[i]}`;
      if (!sameBytes(sources.get(files[i])!, join(copy, files[i]))) return `${label} differs at ${files[i]}`;
    }
  }
  return undefined;
}

function matchingOperatorPath(entry: InstalledExtension, generation: string): string | undefined {
  if (entry.version === generation && typeof entry.spec === "string" && isExtensionPathSpec(entry.spec)) return entry.spec;
}

/** Registry packages reconcile to the running generation. A scoped path can only repair its own generation. */
export function reconcilesOperatorExtension(entry: InstalledExtension, generation: string): boolean {
  return isReleaseExtension(entry) || (entry.pkg.startsWith("@cotal-ai/") && matchingOperatorPath(entry, generation) !== undefined);
}

/** The source for a matching-generation repair is the operator's path, if one was recorded. */
export function operatorUpdateSpec(entry: InstalledExtension, generation: string): string {
  return matchingOperatorPath(entry, generation) ?? `${entry.pkg}@${generation}`;
}

/**
 * Why `cotal update` still has to reinstall a first-party operator extension, or undefined when npm's
 * own record in the prefix proves it installed at this generation: the entry is recorded at this
 * generation and any recorded spec matches what the update would install. The prefix lock records
 * the package at that version, every package the lock records is on disk at its recorded version
 * ({@link prefixLockDiffers}), and the extension's resolved entry is a nonempty regular file
 * that Node can import with its dependencies.
 * Any doubt is a reason, and a reason runs the ordinary reinstall.
 */
export function operatorInstallDiffers(entry: InstalledExtension, generation: string): string | undefined {
  const spec = operatorUpdateSpec(entry, generation);
  if (entry.version !== generation) return `recorded at ${entry.version}, not ${generation}`;
  if (typeof entry.spec === "string" && entry.spec !== spec) return `recorded spec ${entry.spec} is not ${spec}`;
  const differs = prefixLockDiffers();
  if (differs) return differs;
  const lock = JSON.parse(readFileSync(join(extensionsDir(), "package-lock.json"), "utf8")) as { packages: Record<string, LockEntry> };
  const locked = lock.packages[`node_modules/${entry.pkg}`]?.version;
  if (locked === undefined) return "the prefix lock does not record it";
  if (locked !== generation) return `the prefix lock records it at ${String(locked)}`;
  const installed = installedExtensionPackage(entry.pkg);
  if (!installed) return "not installed on disk";
  if (installed.version !== generation) return `installed at ${installed.version}, not ${generation}`;
  const path = resolveExtensionEntry(extensionPackageDir(entry.pkg), installed);
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile()) return "entry file is missing";
  if (file.size === 0) return "entry file is empty";
  // Import in a fresh process so registrations and Node's module cache stay out of the updater.
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1]); process.exit(0)", pathToFileURL(path).href], {
    stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL", windowsHide: true,
  });
  return probe.status === 0 ? undefined : "entry file failed to load";
}

/**
 * Why the extensions prefix is not the tree its lock records, or undefined when every recorded
 * package is on disk at its recorded version. This is the same comparison npm makes before it
 * decides a reinstall changes nothing, made once for the whole prefix rather than once per
 * built-in, so an update that skips a reinstall still leaves no missing or skewed dependency behind.
 */
export function prefixLockDiffers(): string | undefined {
  return lockDiffers();
}

/** Check the complete prefix except for recorded first-party operator packages that need their own
 *  reinstall. Keep checking hoisted dependencies and stale stage entries: neither belongs to an
 *  operator's private subtree. Recovery checks the built-in package roots individually. */
export function builtInLockDiffers(builtInPackages: ReadonlySet<string>, checkBuiltInsSeparately = false): string | undefined {
  const operators = loadExtensionsManifest().extensions.flatMap(({ pkg, version }) => {
    if (!pkg.startsWith("@cotal-ai/") || builtInPackages.has(pkg)) return [];
    try {
      if (installedExtensionPackage(pkg)?.version === version) return [];
    } catch { /* Unreadable operator metadata also needs its own reinstall. */ }
    return [`node_modules/${pkg}`];
  });
  const separateRoots = checkBuiltInsSeparately ? new Set([...builtInPackages].map((pkg) => `node_modules/${pkg}`)) : undefined;
  return lockDiffers((key) => !separateRoots?.has(key) && !operators.some((root) => key === root || key.startsWith(`${root}/node_modules/`)));
}

function lockDiffers(include: (key: string) => boolean = () => true): string | undefined {
  const prefix = extensionsDir();
  let lock: { packages?: Record<string, LockEntry> };
  try {
    lock = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")) as typeof lock;
  } catch (e) {
    return `the prefix lock is unreadable: ${(e as Error).message}`;
  }
  if (!lock.packages || typeof lock.packages !== "object") return "the prefix lock records no packages";
  for (const [key, recorded] of Object.entries(lock.packages)) {
    if (key === "" || recorded.link === true || !include(key)) continue;
    if (typeof recorded.version !== "string") return `the prefix lock records no version for ${key}`;
    let actual: unknown;
    try {
      actual = (JSON.parse(readFileSync(join(prefix, key, "package.json"), "utf8")) as { version?: unknown }).version;
    } catch {
      // npm installs an optional package only on a platform its `os`, `cpu` and `libc` lists admit; one
      // the lock records for another platform is absent by npm's own rule, not missing.
      if (recorded.optional === true && platformExcludesHost(lockedPlatform(key, recorded))) continue;
      return `${key} is recorded in the prefix lock but not installed`;
    }
    if (actual !== recorded.version) return `${key} is ${String(actual)} on disk and ${recorded.version} in the prefix lock`;
  }
  return undefined;
}

/** The payload's regular files, sorted, relative to `root`, with nested `node_modules` and `.git`
 *  left out the way the stager leaves them out; or why the tree cannot be compared. */
function payloadFiles(root: string): string[] | string {
  const files: string[] = [];
  const walk = (dir: string, rel: string): string | undefined => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return `cannot be read at ${rel || "."}: ${(e as Error).message}`;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(rel, entry.name);
      if (entry.isSymbolicLink()) return `contains a link at ${path}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        const problem = walk(join(dir, entry.name), path);
        if (problem) return problem;
      } else if (entry.isFile()) files.push(path);
      else return `contains a special file at ${path}`;
    }
    return undefined;
  };
  return walk(root, "") ?? files;
}

interface LockEntry {
  readonly version?: unknown;
  readonly link?: unknown;
  readonly optional?: unknown;
  readonly os?: unknown;
  readonly cpu?: unknown;
  readonly libc?: unknown;
  readonly integrity?: unknown;
}

/** npm 10 drops libc from the lock. Only restore it for a known archive at its own package path. */
function lockedPlatform(key: string, entry: LockEntry): LockEntry {
  if (process.platform !== "linux" || entry.libc !== undefined || typeof entry.integrity !== "string") return entry;
  if (!key.startsWith("node_modules/") || key.includes("..")) return entry;
  const name = key.slice("node_modules/".length).split("/node_modules/").at(-1);
  const pinned = lockedPlatforms.get(`${name}@${entry.version}`);
  return pinned?.integrity === entry.integrity ? { ...entry, libc: pinned.libc } : entry;
}

/** npm's platform rule for a package (npm-install-checks `checkPlatform`): it is left out of this
 *  host when its `os`, `cpu` or `libc` list does not admit the host, and a `libc` requirement on a
 *  host whose libc npm cannot name is left out too. A list this function cannot read admits the host,
 *  so the absent package is reported rather than excused. */
export function platformExcludesHost(
  entry: Pick<LockEntry, "os" | "cpu" | "libc">,
  host: { platform: string; arch: string; libc: () => string | undefined } = { platform: process.platform, arch: process.arch, libc: hostLibc },
): boolean {
  if (entry.os !== undefined && !admits(host.platform, entry.os)) return true;
  if (entry.cpu !== undefined && !admits(host.arch, entry.cpu)) return true;
  if (entry.libc !== undefined) {
    const libc = host.libc();
    if (!libc || !admits(libc, entry.libc)) return true;
  }
  return false;
}

/** npm-install-checks `checkList`: a string is a one-entry list, `["any"]` admits everything, and
 *  the value must match none of the negated (`!x`) entries and, when a plain entry exists, at least
 *  one of them. Anything that is not a list of strings is read as admitting the host. */
export function admits(value: string, list: unknown): boolean {
  const entries = typeof list === "string" ? [list] : Array.isArray(list) && list.every((entry) => typeof entry === "string") ? list : undefined;
  if (entries === undefined) return true;
  if (entries.length === 1 && entries[0] === "any") return true;
  let negated = 0;
  let match = false;
  for (const entry of entries) {
    const negate = entry.startsWith("!");
    const test = negate ? entry.slice(1) : entry;
    if (negate) {
      negated++;
      if (value === test) return false;
    } else match = match || value === test;
  }
  return match || negated === entries.length;
}

/** The host's libc family the way npm names it (npm-install-checks `current-env`): on Linux, read
 *  from `/usr/bin/ldd`, else from the process report; elsewhere there is none. */
function hostLibc(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const ldd = readFileSync("/usr/bin/ldd", "utf8");
    if (ldd.includes("musl")) return "musl";
    if (ldd.includes("GNU C Library")) return "glibc";
    return undefined;
  } catch {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown }; sharedObjects?: unknown } | undefined;
    if (report?.header?.glibcVersionRuntime) return "glibc";
    if (Array.isArray(report?.sharedObjects) && report.sharedObjects.some((file) => typeof file === "string" && (file.includes("libc.musl-") || file.includes("ld-musl-")))) return "musl";
    return undefined;
  }
}

function sameBytes(a: string, b: string): boolean {
  if (statSync(a).size !== statSync(b).size) return false;
  return readFileSync(a).equals(readFileSync(b));
}
