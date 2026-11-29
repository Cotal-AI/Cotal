import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ProcessIdentityRecord } from "@cotal-ai/workspace";

const ptyPackage = `@lydell/node-pty-linux-${process.arch}`;
const ptyFile = `prebuilds/linux-${process.arch}/pty.node`;
const bundledPty = `/node_modules/${ptyPackage}/${ptyFile}`;
const npmEntry = "/lib/node_modules/cotal-ai/dist/cotal.js";

const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

function directoryIdentity(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory()) throw new Error("not an installation directory");
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** The npm prefix of a retained generation package, or none when the path is not one. */
function generationPrefix(packageRoot: string): string | undefined {
  const marker = `${sep}lib${sep}.cotal-generations${sep}`;
  const at = packageRoot.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = packageRoot.slice(at + marker.length).split(sep);
  if (rest.length !== 2 || !/^[a-f0-9]{32}$/.test(rest[0]!) || rest[1] !== "cotal-ai") return undefined;
  return packageRoot.slice(0, at);
}

/** Resolve without importing the Manager or loading its addon into the updater. */
function managerPty(entry: string): string | undefined {
  for (const modules of createRequire(entry).resolve.paths("@cotal-ai/manager") ?? []) {
    try {
      const manager = realpathSync(join(modules, "@cotal-ai/manager"));
      const pty = createRequire(join(manager, "package.json")).resolve("@lydell/node-pty");
      for (const base of createRequire(pty).resolve.paths(ptyPackage) ?? []) {
        try { return realpathSync(join(base, ptyPackage, ptyFile)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
  }
  return undefined;
}

/** A missing JS entry leaves no mapping. Require a live native dependency from an npm package
 * at the former launch location or its renamed prefix. A proven rename can identify the
 * installation whether the Manager loaded its plain package or a retained generation. */
export function mappedManagerInstallScope(pin: ProcessIdentityRecord | { pid: number }, argv: readonly string[], ownEntry: string): "local" | "foreign" | "unknown" {
  if (!("token" in pin)) return "unknown";
  const verb = argv.findIndex(arg => ["supervise", "__daemon-manager", "__service-manager", "__machine-manager"].includes(arg));
  const launch = argv[verb - 1];
  if (!launch || !isAbsolute(launch) || !launch.endsWith(npmEntry) ||
      argv.slice(1, verb - 1).some(arg => arg !== "--max-semi-space-size=1")) return "unknown";
  try {
    const proc = `/proc/${pin.pid}`;
    if (/(?:^|\0)NODE_(?:OPTIONS|PATH)=[^\0]/.test(readFileSync(`${proc}/environ`, "utf8"))) return "unknown";
    if (readlinkSync(`${proc}/ns/mnt`) !== readlinkSync("/proc/self/ns/mnt")) return "unknown";
    const root = statSync(`${proc}/root`, { bigint: true }), ours = statSync("/", { bigint: true });
    if (root.dev !== ours.dev || root.ino !== ours.ino) return "unknown";
    const ownRoot = dirname(dirname(ownEntry));
    const ownPrefix = ownEntry.endsWith(npmEntry) ? ownEntry.slice(0, -npmEntry.length) : generationPrefix(ownRoot);
    const ownDirectory = ownPrefix === undefined ? undefined : directoryIdentity(ownPrefix || "/");
    if (ownPrefix !== undefined && ownDirectory === undefined) return "unknown";
    const launchPrefix = launch.slice(0, -npmEntry.length) || "/";
    const launchDirectory = directoryIdentity(launchPrefix);
    const ownStore = ownPrefix === undefined
      ? join(dirname(dirname(ownRoot)), ".cotal-generations")
      : join(ownPrefix, "lib", ".cotal-generations");
    const ownPty = managerPty(ownEntry);
    if (!ownPty) return "unknown";
    const native = statSync(ownPty, { bigint: true });
    const isOwn = (path: string) => within(ownRoot, path) || within(ownStore, path) || path === ownPty;
    if (isOwn(launch)) return "unknown";
    const executable = statSync(`${proc}/exe`, { bigint: true }), node = statSync("/proc/self/exe", { bigint: true });
    if (executable.dev !== node.dev || executable.ino !== node.ino) return "unknown";
    const references = [readlinkSync(`${proc}/exe`), readlinkSync(`${proc}/cwd`)];
    for (const fd of readdirSync(`${proc}/fd`)) {
      try { references.push(readlinkSync(`${proc}/fd/${fd}`)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    let ownReference = references.some(path => isAbsolute(path) && isOwn(path.replace(/ \(deleted\)$/, "")));
    let local = false, foreign = false;
    for (const line of readFileSync(`${proc}/maps`, "utf8").trimEnd().split("\n")) {
      const map = /^[\da-f]+-[\da-f]+\s+([rwxps-]{4})\s+[\da-f]+\s+([\da-f]+):([\da-f]+)\s+(\d+)[ \t]*(.*)$/.exec(line);
      if (!map) return "unknown";
      const [, permissions, major, minor, ino, name] = map;
      if (!name?.startsWith("/")) continue;
      // procfs escapes newlines indistinguishably from a literal backslash sequence.
      if (name.includes("\\012")) return "unknown";
      const path = name.replace(/ \(deleted\)$/, "");
      const dev = (BigInt(`0x${major}`) & 0xfffn) << 8n | (BigInt(`0x${major}`) & ~0xfffn) << 32n |
        (BigInt(`0x${minor}`) & 0xffn) | (BigInt(`0x${minor}`) & ~0xffn) << 12n;
      ownReference ||= isOwn(path) || dev === native.dev && BigInt(ino!) === native.ino;
      if (!permissions!.includes("x") || path !== name || !path.endsWith(bundledPty)) continue;
      const packageRoot = path.slice(0, -bundledPty.length);
      const mappedEntry = join(packageRoot, "dist/cotal.js");
      const retainedPrefix = generationPrefix(packageRoot);
      const mappedPrefix = mappedEntry.endsWith(npmEntry) ? mappedEntry.slice(0, -npmEntry.length) : retainedPrefix;
      if (mappedPrefix === undefined) continue;
      const mappedDirectory = directoryIdentity(mappedPrefix || "/");
      if (mappedDirectory === undefined) continue;
      const movedLaunch = launchDirectory === undefined;
      if (movedLaunch) {
        const launchParent = directoryIdentity(dirname(launchPrefix));
        if (!launchParent || launchParent !== directoryIdentity(dirname(mappedPrefix || "/"))) continue;
      } else if (mappedDirectory !== launchDirectory) {
        // Do not infer a rename past a surviving launch prefix.
        return "unknown";
      }
      const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
      if (pkg.name !== "cotal-ai" || pkg.bin?.cotal !== "./dist/cotal.js" || realpathSync(mappedEntry) !== mappedEntry || managerPty(mappedEntry) !== path) continue;
      const mapped = statSync(path, { bigint: true });
      if (mapped.dev !== dev || mapped.ino !== BigInt(ino!)) continue;
      if (mappedDirectory === ownDirectory) local ||= movedLaunch;
      else if (!isOwn(mappedEntry)) foreign = true;
    }
    // A zombie can still have the original start token. Read state and start time together.
    const stat = readFileSync(`${proc}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (fields[0] !== "Z" && fields[0] !== "X" && fields[19] === pin.token) {
      if (local && !foreign) return "local";
      if (foreign && !local && !ownReference) return "foreign";
    }
  } catch { /* Incomplete process evidence leaves custody unknown. */ }
  return "unknown";
}
