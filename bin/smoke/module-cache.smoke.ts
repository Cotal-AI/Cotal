/**
 * The operator CLI remembers module resolution in the OS user's Cotal directory.
 *
 * A status read loads the workflow surface before it fetches a credential. The first
 * launch writes where every specifier landed. The next launch uses that memory, and a
 * memory it cannot trust (a missing file, a broken document, or the disable switch) is
 * ignored. The directory stays private whatever the umask was.
 *
 * Requires the binary built (`pnpm --filter cotal-ai... build`).
 *
 * Run: pnpm smoke:module-cache
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliModuleResolveDir } from "../module-cache.js";
import { userCotalDir } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";

const BIN = join(import.meta.dirname, "..", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`\u2717 ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

const { check, finish } = createSuite();
const sandbox = mkdtempSync(join(tmpdir(), "cotal-module-cache-"));
rmSync(sandbox, { recursive: true, force: true });
mkdirSync(sandbox, { recursive: true });
process.on("exit", () => rmSync(sandbox, { recursive: true, force: true }));

check("the resolve cache is module-resolve under this user's Cotal directory", cliModuleResolveDir() === join(userCotalDir(), "module-resolve"), cliModuleResolveDir());

const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_") && key !== "NODE_COMPILE_CACHE" && key !== "NODE_DISABLE_COMPILE_CACHE"));

function launch(home: string, extra: Record<string, string> = {}, umask?: string): { status: number | null; stderr: string } {
  const env = { ...inherited, HOME: home, COTAL_HOME: join(home, "cotal-home"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...extra };
  const args = [BIN, "run", "--not-an-option"];
  const result = umask === undefined
    ? spawnSync(process.execPath, args, { cwd: home, env, encoding: "utf8", timeout: 60_000 })
    : spawnSync("sh", ["-c", "umask " + umask + "; exec \"$0\" \"$@\"", process.execPath, ...args], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stderr: result.stderr ?? "" };
}

function cacheFiles(home: string): string[] {
  const dir = join(home, ".cotal", "module-resolve");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => join(dir, name));
}

function readCache(home: string): { v?: unknown; stamp?: unknown; map?: Record<string, string> } {
  const files = cacheFiles(home);
  check("one resolve cache is written", files.length === 1, files);
  return JSON.parse(readFileSync(files[0]!, "utf8")) as { v?: unknown; stamp?: unknown; map?: Record<string, string> };
}

const home = join(sandbox, "home");
mkdirSync(home, { recursive: true });
const first = launch(home);
check("the first run resolves run and refuses the unknown option", first.status !== 0 && first.stderr.includes("Unknown option '--not-an-option'") && first.stderr.includes("cotal run"), { status: first.status, stderr: first.stderr.slice(0, 300) });
check("the first run does not complain about the cache", !/compile cache|module cache/i.test(first.stderr), first.stderr.slice(0, 300));
const cache = readCache(home);
const values = Object.values(cache.map ?? {});
check("the cache records the workflow surface and the auth provider", cache.v === 1 && typeof cache.stamp === "string" && values.some((url) => url.includes("/runtime/dist/index.js")) && values.some((url) => url.includes("/auth/dist/provider.js")), { entries: values.length });
const cachePath = cacheFiles(home)[0]!;
const cacheDir = join(home, ".cotal", "module-resolve");
check("the cache directory is private", (statSync(cacheDir).mode & 0o777) === 0o700, (statSync(cacheDir).mode & 0o777).toString(8));
check("the cache file is private", (statSync(cachePath).mode & 0o777) === 0o600, (statSync(cachePath).mode & 0o777).toString(8));
check("COTAL_HOME does not redirect the resolve cache", !cachePath.startsWith(join(home, "cotal-home")), cachePath);

const openHome = join(sandbox, "umask");
mkdirSync(openHome, { recursive: true });
const opened = launch(openHome, {}, "000");
check("a wide umask still leaves the cache private", opened.status !== 0 && cacheFiles(openHome).length === 1 && (statSync(cacheFiles(openHome)[0]!).mode & 0o777) === 0o600 && (statSync(join(openHome, ".cotal", "module-resolve")).mode & 0o777) === 0o700, { status: opened.status, mode: cacheFiles(openHome)[0] ? (statSync(cacheFiles(openHome)[0]).mode & 0o777).toString(8) : "missing" });

const saved = JSON.parse(readFileSync(cachePath, "utf8")) as { map: Record<string, string> };
for (const key of Object.keys(saved.map)) if (saved.map[key]!.startsWith("file:")) saved.map[key] = "file:///tmp/cotal-module-cache-missing.js";
writeFileSync(cachePath, JSON.stringify(saved), { mode: 0o600 });
chmodSync(cachePath, 0o600);
const repaired = launch(home);
const repairedValues = Object.values(readCache(home).map ?? {});
check("a cache of missing files is resolved again and the run still refuses the option", repaired.status !== 0 && repaired.stderr.includes("Unknown option '--not-an-option'") && !repaired.stderr.includes("cotal-module-cache-missing") && repairedValues.some((url) => url.includes("/runtime/dist/index.js")), { status: repaired.status, entries: repairedValues.length });

writeFileSync(cachePath, "{", { mode: 0o600 });
const broken = launch(home);
check("a broken cache document is ignored and the run still refuses the option", broken.status !== 0 && broken.stderr.includes("Unknown option '--not-an-option'") && readCache(home).v === 1, { status: broken.status, stderr: broken.stderr.slice(0, 200) });

const offHome = join(sandbox, "off");
mkdirSync(offHome, { recursive: true });
const off = launch(offHome, { COTAL_DISABLE_MODULE_CACHE: "1" });
check("the disable switch leaves no resolve cache and the run still refuses the option", off.status !== 0 && off.stderr.includes("Unknown option '--not-an-option'") && cacheFiles(offHome).length === 0, { status: off.status, files: cacheFiles(offHome), stderr: off.stderr.slice(0, 200) });

finish();
