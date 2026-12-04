import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ExecutionIdentity {
  readonly logicalEntry: string;
  readonly loadedEntry: string;
  readonly launchEntry?: string;
  readonly hostedManagerHome?: string;
}

function privateHostedRuntime(home: string, loaded: string): boolean {
  if ((process.platform !== "linux" && process.platform !== "darwin") || !isAbsolute(home) || realpathSync.native(home) !== home) return false;
  const store = join(home, "daemon", "app-manager-runtimes");
  const [hash, name, extra] = relative(store, loaded).split(sep);
  if (!hash || !/^[a-f0-9]{64}$/.test(hash) || name !== "runtime" || extra !== undefined) return false;
  for (const dir of [home, join(home, "daemon"), store, join(store, hash)]) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.geteuid!() || (info.mode & 0o777) !== 0o700) return false;
  }
  return true;
}

/** Process-local identity supplied by the built-ins bootstrap, never inherited from the environment. */
export function executionIdentity(): ExecutionIdentity | undefined {
  const value: unknown = Reflect.get(globalThis, Symbol.for("cotal.execution.identity"));
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || !Object.isFrozen(value)) throw new Error("invalid execution identity");
  const record = value as ExecutionIdentity;
  for (const entry of [record.logicalEntry, record.loadedEntry]) {
    if (typeof entry !== "string" || !isAbsolute(entry) || resolve(entry) !== entry || entry !== join(dirname(dirname(entry)), "dist", "cotal.js")) throw new Error("invalid execution entry identity");
  }
  const logical = dirname(dirname(record.logicalEntry)), loaded = dirname(dirname(record.loadedEntry));
  const hosted = typeof record.hostedManagerHome === "string" && privateHostedRuntime(record.hostedManagerHome, loaded);
  for (const entry of [record.logicalEntry, record.loadedEntry]) {
    if (hosted && entry === record.logicalEntry && entry !== record.loadedEntry) continue;
    if (realpathSync.native(entry) !== entry) throw new Error("invalid execution entry identity");
    const root = dirname(dirname(entry));
    const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; bin?: { cotal?: unknown } };
    if (meta.name !== "cotal-ai" || meta.bin?.cotal !== "./dist/cotal.js" || entry !== join(root, "dist", "cotal.js"))
      throw new Error("execution identity does not name the declared cotal entry");
  }
  if (logical !== loaded) {
    const rel = relative(join(dirname(dirname(logical)), ".cotal-generations"), loaded);
    const parts = rel.split(sep);
    if ((isAbsolute(rel) || parts.length !== 2 || !/^[a-f0-9]{32}$/.test(parts[0]!) || parts[1] !== "cotal-ai") &&
        !hosted)
      throw new Error("loaded execution identity is outside the owning generation store");
  }
  if (record.launchEntry !== undefined && (!isAbsolute(record.launchEntry) || (hosted ? record.launchEntry : realpathSync.native(record.launchEntry)) !== record.logicalEntry)) throw new Error("execution launch route differs from logical entry");
  return record;
}

/** Stable installed destination, separate from the immutable package this process loaded. */
export function logicalExecutionEntry(): string | undefined {
  return executionIdentity()?.logicalEntry;
}
