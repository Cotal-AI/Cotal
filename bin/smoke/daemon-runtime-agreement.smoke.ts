/**
 * One daemon, one socket, whatever XDG_RUNTIME_DIR a client has. The service starts the way its unit does
 * (variable from the user manager, here unset), then the CLI and the app's bridge connect with a variable that
 * names a file, a missing path or a path too long for the socket. All reach the service's socket by the shared rule.
 * A per-user directory that fails the ownership or mode check is never used, and the refusal stays.
 *
 * Run: tsx bin/smoke/daemon-runtime-agreement.smoke.ts   (Linux only, built CLI)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";

if (process.platform !== "linux") skipSuite("daemon-runtime-agreement: Linux only");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cli = join(repo, "bin", "dist", "cotal.js");
const perUser = `/run/user/${process.geteuid!()}`;
if (!existsSync(perUser) || (lstatSync(perUser).mode & 0o777) !== 0o700) skipSuite("daemon-runtime-agreement: needs a private /run/user/<uid>");
const root = mkdtempSync(join(tmpdir(), "cotal-rt-agree-"));
const home = join(root, "home"), daemonHome = join(root, "dh");
mkdirSync(home, { recursive: true, mode: 0o700 });
mkdirSync(daemonHome, { mode: 0o700 });
const file = join(root, "a-file"); writeFileSync(file, "");
const tooLong = join(root, "r".repeat(120));
mkdirSync(tooLong, { mode: 0o700 });
const preload = pathToFileURL(join(repo, "bin", "smoke", "fixtures", "no-per-user-runtime.mjs")).href;
const baseEnv = (runtime: string | undefined, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(root, "config"), TMPDIR: root,
  COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", NO_COLOR: "1",
  ...(runtime === undefined ? {} : { XDG_RUNTIME_DIR: runtime }), ...extra,
});
let checks = 0;
const check = (name: string, ok: unknown, detail?: unknown) => { assert.ok(ok, `${name} ${detail === undefined ? "" : JSON.stringify(detail)}`); checks++; console.log(`  ✓ ${name}`); };

function run(args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "daemon", ...args], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (b) => { out += String(b); });
    child.stderr.on("data", (b) => { err += String(b); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.stdin.end(input ?? "");
  });
}
const status = (runtime: string | undefined, extra?: NodeJS.ProcessEnv) => run(["status", "--daemon-home", daemonHome, "--json"], baseEnv(runtime, extra));
const bridge = (runtime: string | undefined) => run(["desktop", "--daemon-home", daemonHome], baseEnv(runtime), `${JSON.stringify({ op: "status" })}\n`);

async function start(runtime?: string): Promise<{ child: ChildProcess; out: () => string; err: () => string }> {
  const child = spawn(process.execPath, [cli, "daemon", "serve", "--daemon-home", daemonHome], { cwd: root, env: baseEnv(runtime), stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout!.on("data", (b) => { out += String(b); });
  child.stderr!.on("data", (b) => { err += String(b); });
  const deadline = Date.now() + 30_000;
  while (!/daemon ready at/.test(out) && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  return { child, out: () => out, err: () => err };
}

const stop = async (s: Awaited<ReturnType<typeof start>>) => {
  s.child.kill("SIGTERM");
  await new Promise((r) => (s.child.exitCode === null && s.child.signalCode === null ? s.child.once("exit", r) : r(undefined)));
};
const expected = daemonPathsFor(daemonHome, { XDG_RUNTIME_DIR: undefined }).socket;
const service = await start();
try {
  check("the service started normally under the per-user directory", service.out().includes(`daemon ready at ${expected}`) && expected.startsWith(`${perUser}/cotal/`), service.out());
  check("a service whose variable is fine logs no runtime-directory note", !service.err().includes("XDG_RUNTIME_DIR"), service.err());
  for (const [what, runtime] of [["unset", undefined], ["a file", file], ["a missing path", join(root, "absent")], ["a path too long for the socket", tooLong]] as const) {
    const s = await status(runtime);
    const doc = JSON.parse(s.out);
    check(`the CLI reaches the service with XDG_RUNTIME_DIR ${what}`, s.code === 0 && doc.outcome === "ok" && doc.result?.pid === service.child.pid, s);
    const b = await bridge(runtime);
    const frame = b.out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((f) => f.event === "result");
    check(`the app's bridge reaches the service with XDG_RUNTIME_DIR ${what}`, frame?.ok === true, b);
    const shared = daemonPathsFor(daemonHome, { XDG_RUNTIME_DIR: runtime }).socket;
    check(`the shared rule, which a hosted Manager uses, gives the same socket with XDG_RUNTIME_DIR ${what}`, shared === expected, shared);
  }
  const causeOf = (doc: any) => doc.error?.cause?.detail?.runtimeCause;
  const frameCause = (b: { out: string }) => b.out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((f) => f.event === "result")?.error?.detail?.runtimeCause;
  // Each refusal names the one cause that is true, so the app can pick its sentence. The same field reaches the CLI and the bridge.
  for (const [shown, runtime, cause] of [
    ["loose", file, "unsafe-directory"], ["foreign", file, "unsafe-directory"], ["loose", tooLong, "unsafe-directory"],
    ["absent", file, "variable-unusable"], ["absent", join(root, "absent"), "variable-unusable"], ["absent", tooLong, "path-too-long"],
    ["absent", undefined, "no-per-user-directory"], ["loose", undefined, "unsafe-directory"], ["foreign", undefined, "unsafe-directory"],
  ] as const) {
    const extra = { NODE_OPTIONS: `--import ${preload}`, SMOKE_PER_USER_RUNTIME: shown };
    const s = await status(runtime, extra);
    const doc = JSON.parse(s.out);
    const what = `a ${shown} per-user directory with XDG_RUNTIME_DIR ${runtime === undefined ? "unset" : runtime === file ? "a file" : runtime === tooLong ? "too long" : "missing"}`;
    check(`${what} is never used and the CLI names the cause ${cause}`, s.code === 2 && doc.error?.cause?.code !== undefined && causeOf(doc) === cause, s.out.slice(0, 300));
    const b = await run(["desktop", "--daemon-home", daemonHome], baseEnv(runtime, extra), `${JSON.stringify({ op: "status" })}\n`);
    check(`${what}: the bridge frame carries the same cause`, frameCause(b) === cause, b.out.slice(0, 300));
  }
} finally {
  await stop(service);
}
const broken = await start(file);
try {
  const lines = broken.err().split("\n").filter((l) => l.includes("XDG_RUNTIME_DIR"));
  check("a service started with a broken variable binds the same socket", broken.out().includes(`daemon ready at ${expected}`), broken.out());
  check("it logs one line naming the directory it used and why, with no secrets", lines.length === 1 && lines[0]!.includes(perUser) && lines[0]!.includes("does not name a usable directory"), lines);
  const s = await status(undefined);
  check("a client with the variable unset reaches it", s.code === 0 && JSON.parse(s.out).result?.pid === broken.child.pid, s);
} finally {
  await stop(broken);
}
rmSync(dirname(daemonPathsFor(daemonHome, { XDG_RUNTIME_DIR: undefined }).socket), { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
console.log(`COTAL_SMOKE_SENTINEL cells=${checks} passed=${checks} failed=0`);
