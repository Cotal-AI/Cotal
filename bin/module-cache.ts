/**
 * Cross-process module cache for the operator CLI.
 *
 * A status read loads the workflow surface, the auth provider, and the command
 * dispatcher before it can fetch a credential. Resolving that graph walks
 * thousands of package paths. On a slow filesystem the walk takes longer than
 * the caller's deadline, so the read cannot report a restarting authority in time.
 *
 * Node's compile cache removes the parse from every launch after the first.
 * A resolve hook remembers where each specifier landed, so later launches skip
 * the walk. Both are best-effort. A cache this process cannot open is ignored
 * and the command runs as it does without one.
 *
 * The directory is this OS user's own Cotal directory, the same place a seat
 * keeps its compile cache, and `COTAL_HOME` does not redirect it. Node's
 * `NODE_COMPILE_CACHE` and `NODE_DISABLE_COMPILE_CACHE` still own the compile
 * cache. `COTAL_DISABLE_MODULE_CACHE=1` turns both caches off.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ResolveHookContext } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const nodeModule = createRequire(import.meta.url)("node:module") as typeof import("node:module");

const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 50_000;

/** This OS user's Cotal directory. Repeats `userCotalDir()` so the bootstrap does not import workspace. */
function userDirectory(): string {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "Cotal");
  return join(homedir(), ".cotal");
}

/** Where remembered module resolutions are stored. */
export function cliModuleResolveDir(): string {
  return join(userDirectory(), "module-resolve");
}

function packageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return basename(here) === "dist" ? resolve(here, "..") : here;
}

/** Changes when this install, this Node, or the built entry changes, so a stale map is never reused. */
function cacheStamp(): string {
  const root = packageRoot();
  const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
  const version = typeof meta.version === "string" ? meta.version : "";
  let entryMtime = "0";
  try { entryMtime = String(statSync(join(root, "dist", "cotal.js")).mtimeMs); } catch { /* a source launch has no built entry */ }
  return `${version}\n${process.versions.node}\n${entryMtime}`;
}

function cacheFile(): string {
  const id = createHash("sha256").update(packageRoot()).digest("hex").slice(0, 16);
  return join(cliModuleResolveDir(), `${id}.json`);
}

function cacheKey(specifier: string, context: ResolveHookContext): string {
  const conditions = context.conditions?.join(",") ?? "";
  let attributes = "";
  try {
    const attrs = context.importAttributes;
    if (attrs && typeof attrs === "object") {
      const keys = Object.keys(attrs);
      if (keys.length) attributes = JSON.stringify(attrs, keys.sort());
    }
  } catch { /* two rare attribute shapes may share an entry and resolve again */ }
  return `${context.parentURL ?? ""}\0${specifier}\0${conditions}\0${attributes}`;
}

function usable(url: string): boolean {
  if (url.startsWith("node:")) return true;
  if (!url.startsWith("file:")) return false;
  try { return existsSync(fileURLToPath(url)); } catch { return false; }
}

let active = false;
let compileEnabled = false;
let dirty = false;
let resolved: Map<string, string> | undefined;
let file: string | undefined;
let stamp: string | undefined;

function loadResolved(path: string, current: string): Map<string, string> {
  const map = new Map<string, string>();
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CACHE_BYTES) return map;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  const body = parsed as { v?: unknown; stamp?: unknown; map?: unknown };
  if (body.v !== 1 || body.stamp !== current || !body.map || typeof body.map !== "object" || Array.isArray(body.map)) return map;
  for (const [key, value] of Object.entries(body.map)) {
    if (typeof value !== "string" || (!value.startsWith("file:") && !value.startsWith("node:"))) continue;
    map.set(key, value);
    if (map.size >= MAX_ENTRIES) break;
  }
  return map;
}

function enableCompileCache(): void {
  if (process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE) return;
  if (typeof nodeModule.enableCompileCache !== "function") return;
  const dir = join(userDirectory(), "compile-cache");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const result = nodeModule.enableCompileCache(dir);
  if (result.status === nodeModule.constants.compileCacheStatus.FAILED) return;
  compileEnabled = true;
}

/**
 * Enable both caches before the program graph loads. A second call is a no-op.
 * Failures are silent: the command must start even when the cache cannot.
 */
export function enableCliModuleCache(): void {
  if (active || process.env.COTAL_DISABLE_MODULE_CACHE === "1") return;
  active = true;
  try { enableCompileCache(); } catch { /* compile without a cache */ }
  if (typeof nodeModule.registerHooks !== "function") return;
  try {
    stamp = cacheStamp();
    file = cacheFile();
    try { resolved = loadResolved(file, stamp); } catch { resolved = new Map(); }
    const map = resolved;
    nodeModule.registerHooks({
      resolve(specifier, context, next) {
        const key = cacheKey(specifier, context);
        try {
          const hit = map.get(key);
          if (hit && usable(hit)) return { url: hit, shortCircuit: true };
        } catch { /* a bad entry resolves again */ }
        const result = next(specifier, context);
        try {
          const url = result.url;
          if ((url.startsWith("file:") || url.startsWith("node:")) && map.get(key) !== url && (map.has(key) || map.size < MAX_ENTRIES)) {
            map.set(key, url);
            dirty = true;
          }
        } catch { /* remembering the result is optional */ }
        return result;
      },
    });
    process.on("exit", () => {
      flushCliModuleCache();
      if (!compileEnabled || typeof nodeModule.flushCompileCache !== "function") return;
      try { nodeModule.flushCompileCache(); } catch { /* a cache write must not change the exit */ }
    });
  } catch { /* resolve without a memory of it */ }
}

/** Write the remembered resolutions now. A status read does this before it waits on the network,
 *  because a deadline kill ends the process without running the exit flush. */
export function flushCliModuleCache(): void {
  if (!dirty || !file || !stamp || !resolved) return;
  const path = file;
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    const dir = cliModuleResolveDir();
    try { if (lstatSync(dir).isSymbolicLink()) return; } catch { /* the directory is created below */ }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(tmp, JSON.stringify({ v: 1, stamp, map: Object.fromEntries(resolved) }), { mode: 0o600 });
    renameSync(tmp, path);
    chmodSync(path, 0o600);
    dirty = false;
  } catch {
    try { unlinkSync(tmp); } catch { /* the original error is the one that stopped the save */ }
  }
}
