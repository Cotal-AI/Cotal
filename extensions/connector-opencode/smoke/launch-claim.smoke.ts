/**
 * One launcher of an OpenCode agent name at a time (#3040). The launcher checked the serve records,
 * then probed `opencode --version` and spawned the serve, which recorded itself only then. Two
 * launches that overlapped both passed the check and both started a serve on the agent's SQLite
 * database. The launcher now claims the agent with core's advisory lock first.
 *
 * Drives the built `dist/serve.js` against a stub `opencode` whose version probe takes 1 s (the
 * window) and whose serve announces a session and waits. Headless, so no TUI is attached.
 *
 *  1. Two launches started together: exactly one is refused as already running, and one serve runs.
 *  2. Once that launcher stops, the next launch of the name comes up: the claim was released.
 *  3. A claim left by a launcher that died does not refuse the next launch.
 *
 * Run: pnpm smoke:opencode-launch-claim   (POSIX; needs the connector built)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { FILE_WATCHERS_USED_UP } from "../src/file-watchers.js";
import { OPENCODE_MODEL_MISSING, OPENCODE_READINESS_TIMEOUT_MS, OPENCODE_SIGNED_OUT, OPENCODE_SLOW_START_NOTICE, OPENCODE_UNLOADED, opencodeBootTimeoutMs } from "../src/startup.js";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("launch-claim drives a POSIX stub opencode");

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}

const root = mkdtempSync(join(tmpdir(), "cotal-oc-claim-"));
const stub = join(root, "opencode");
writeFileSync(stub, `#!/bin/sh
case "$1" in
  --version) sleep 1; echo "\${STUB_VERSION:-1.2.3}" ;;
  serve)
    echo "first-run dependency preparation"
    if [ "$STUB_FAIL" = 1 ]; then echo "dependency install refused" >&2; exit 7; fi
    if [ "$STUB_CLEAN_EXIT" = 1 ]; then echo "serve stopped early"; exit 0; fi
    if [ -n "$STUB_REFUSE" ]; then echo "[cotal-connector] plugin loaded" >&2; echo "[cotal-connector] $STUB_REFUSE" >&2; exit 1; fi
    if [ "$STUB_MODEL_MISSING" = 1 ]; then echo '${OPENCODE_MODEL_MISSING}' >&2; exit 1; fi
    if [ "$STUB_SIGNED_OUT" = 1 ]; then echo '${OPENCODE_SIGNED_OUT}' >&2; exit 1; fi
    if [ -n "$STUB_DELAY" ]; then trap 'kill $! 2>/dev/null; exit 0' TERM; sleep "$STUB_DELAY" & wait; fi
    if [ -n "$STUB_ENDS" ]; then
      echo "[cotal-session] stub-session"; sleep 1
      echo "token-made-up-1"; echo "token-made-up-2" >&2
      printf '%s\\n' "$STUB_ENDS" >&2; printf '%s\\n' "\${STUB_AFTER:-a made-up message}" >&2; : > "$STUB_SAID"; exit 1
    fi
    echo "[cotal-session] stub-session"; trap '[ -z "$STUB_ON_STOP" ] || { echo "$STUB_ON_STOP" >&2; : > "$STUB_SAID"; }; kill $! 2>/dev/null; exit 0' TERM; sleep 600 & wait ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
const serveJs = new URL("../dist/serve.js", import.meta.url).pathname;
// While the named file exists, Node's file watcher is refused as Linux refuses it once the user has none left. Using up the
// real ones would stop every other program of this user.
const noWatchers = join(root, "no-watchers.cjs");
writeFileSync(noWatchers, `const fs = require("node:fs"), { watch } = fs;
fs.watch = (...args) => {
  if (fs.existsSync(process.env.STUB_WATCHERS_USED_UP)) throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
  return watch(...args);
};
`);
const watchersUsedUp = (file: string): Record<string, string> => ({ NODE_OPTIONS: `--require=${noWatchers}`, STUB_WATCHERS_USED_UP: file });
const agentHome = join(root, ".cotal", "opencode", "probe");
const bootDir = join(root, ".cotal", "opencode-boot");
const launchers: ChildProcess[] = [];

interface Launch { child: ChildProcess; out: () => string; exited: Promise<number | null> }
function launch(extra: Record<string, string> = {}): Launch {
  const child = spawn(process.execPath, [serveJs], {
    env: { PATH: process.env.PATH, HOME: root, COTAL_NAME: "probe", COTAL_OPENCODE_HOME: root, COTAL_OPENCODE_BIN: stub, COTAL_SERVE_HEADLESS: "1", ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  launchers.push(child);
  let out = "";
  child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr?.on("data", (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, out: () => out, exited };
}
async function until(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (cond()) return true;
  return cond();
}
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
/** The serve records in the agent's home whose process is alive. */
function liveServes(): number {
  if (!existsSync(agentHome)) return 0;
  return readdirSync(agentHome)
    .filter((f) => /^serve(?:\.[0-9a-f]{32})?\.pid$/.test(f))
    .filter((f) => alive(Number(readFileSync(join(agentHome, f), "utf8")))).length;
}
async function stop(l: Launch): Promise<void> {
  if (l.child.exitCode === null && l.child.signalCode === null) l.child.kill("SIGTERM");
  await l.exited;
}

try {
  await check("unsupported OpenCode names the executable that answered the version probe", async () => {
    const shadowDir = join(root, "shadow");
    const oldBinDir = join(root, "old-bin");
    mkdirSync(shadowDir);
    mkdirSync(oldBinDir);
    const shadow = join(shadowDir, "opencode");
    const oldBin = join(oldBinDir, "opencode");
    writeFileSync(shadow, "not an executable\n", { mode: 0o644 });
    writeFileSync(oldBin, '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "0.0.1\\n"\n', { mode: 0o700 });
    const result = spawnSync(process.execPath, [serveJs], {
      env: { PATH: [shadowDir, oldBinDir, process.env.PATH].join(delimiter), HOME: root, COTAL_OPENCODE_HOME: root },
      encoding: "utf8",
      timeout: 5_000,
    });
    const { status, stderr } = result;
    expect(status === 1 && stderr.includes(`unsupported OpenCode version "0.0.1" from ${oldBin};`) &&
      stderr.includes(`Install a supported OpenCode in place of ${oldBin},`) && !stderr.includes(shadow), result);
  });

  await check("a failed boot keeps the server's output in the private boot log, and the launcher's own output carries none of it", async () => {
    const failedBoot = launch({ STUB_FAIL: "1" });
    const code = await failedBoot.exited;
    const logs = readdirSync(bootDir).filter((f) => /^probe\.[0-9a-f]{32}\.log$/.test(f));
    expect(code === 7 && logs.length === 1, { code, logs, out: failedBoot.out() });
    const log = readFileSync(join(bootDir, logs[0]), "utf8");
    expect(log.includes("first-run dependency preparation") && log.includes("dependency install refused"), { log });
    expect((statSync(join(bootDir, logs[0])).mode & 0o777) === 0o600, { mode: statSync(join(bootDir, logs[0])).mode });
    expect((statSync(bootDir).mode & 0o077) === 0, { dirMode: statSync(bootDir).mode });
    expect(failedBoot.out().includes(`boot log: ${join(bootDir, logs[0])}`) && !failedBoot.out().includes("dependency install refused")
      && !failedBoot.out().includes("first-run dependency preparation"), { out: failedBoot.out() });
  });

  await check("OpenCode 2 without the idle opt-out refuses before starting a server", async () => {
    const refused = launch({ STUB_VERSION: "opencode v2.0.20" });
    const code = await refused.exited;
    expect(code === 1 && refused.out().includes("use OpenCode 2.1.2 or later") &&
      !refused.out().includes("OpenCode boot log:") && liveServes() === 0, { code, out: refused.out() });
  });

  await check("with no file watcher left, OpenCode 2 is not started and the launch says why, and OpenCode 1 starts", async () => {
    const usedUp = join(root, "used up");
    writeFileSync(usedUp, "");
    const refused = launch({ STUB_VERSION: "2.6.7", ...watchersUsedUp(usedUp) });
    await until(() => refused.child.exitCode !== null || /\[cotal-serve\]/.test(refused.out()), 8_000);
    const { exitCode } = refused.child, serves = liveServes();
    await stop(refused);
    expect(exitCode === 1 && refused.out() === `[cotal-connector] ${FILE_WATCHERS_USED_UP}\n` && serves === 0, { exitCode, serves, out: refused.out() });
    const first = launch(watchersUsedUp(usedUp));
    const up = await until(() => /\[cotal-serve\]/.test(first.out()), 8_000);
    await stop(first);
    expect(up, first.out());
  });

  await check("a serve that exits 0 before the session handshake fails the launch", async () => {
    // #8124: the launcher forwarded the serve's 0, so the spawn reported success for a seat that never joined.
    const early = launch({ STUB_CLEAN_EXIT: "1" });
    const code = await early.exited;
    const last = early.out().split("\n").filter((line) => line.trim()).at(-1) ?? "";
    expect(code === 1 && last.includes("OpenCode exited before its Cotal session was ready (code 0)") && last.endsWith("Read the boot log for the server's output.")
      && !early.out().includes("serve stopped early"), { code, last });
  });

  await check("a boot the plugin refused names the boot log, which holds the reason, and repeats no line of the server's output", async () => {
    // Any line on the server's pipes can be the native process's, whatever prefix it carries, so the
    // final row points at the private boot log instead of quoting it.
    const reason = "Cannot start events for owner.probe: the broker retains events for this principal. Reuse the previous state root or launch with a new principal.";
    const refused = launch({ STUB_REFUSE: reason });
    const code = await refused.exited;
    const last = refused.out().split("\n").filter((line) => line.trim()).at(-1) ?? "";
    const logs = readdirSync(bootDir).map((f) => readFileSync(join(bootDir, f), "utf8")).join("\n");
    expect(code === 1 && last.endsWith("Read the boot log for the server's output.") && !refused.out().includes(reason) && logs.includes(reason), { code, last });
  });

  await check("a server that ends after the handshake gets one line with the plugin's reason, and nothing else it said is kept", async () => {
    const reason = `[cotal-connector] ${OPENCODE_UNLOADED}`, plain = "[cotal-connector] OpenCode ended after its Cotal session was ready (code 1)";
    const ends = async (name: string, line: string, after?: string): Promise<Record<string, unknown>> => {
      const before = new Set(readdirSync(bootDir)), saidFile = join(root, name);
      const l = launch({ STUB_ENDS: line, STUB_SAID: saidFile, ...(after && { STUB_AFTER: after }) });
      const code = await l.exited;
      const log = readdirSync(bootDir).filter((f) => !before.has(f)).map((f) => readFileSync(join(bootDir, f), "utf8")).join("\n");
      const last = (text: string): string | undefined => text.trimEnd().split("\n").at(-1);
      return { name, code, said: existsSync(saidFile), log: last(log), shown: last(l.out()), leaked: /made-up|x{20}/.test(log + l.out()) };
    };
    const is = (got: Record<string, unknown>, line: string): void => expect(got.code === 1 && got.said === true && got.log === line && got.shown === line && got.leaked === false, got);
    is(await ends("known", reason), `${plain}: ${OPENCODE_UNLOADED}.`);
    is(await ends("inside another line", `made-up ${reason}`), `${plain}.`);
    // The launcher looks at the last 4,096 characters: with this many behind it, half of the sentence is left.
    is(await ends("cut in half", reason, "x".repeat(4_095 - reason.length / 2)), `${plain}.`);
  });

  await check("a stop that was asked for adds no line about an end, whatever the server says", async () => {
    const saidFile = join(root, "said on stop");
    const l = launch({ STUB_ON_STOP: `[cotal-connector] ${OPENCODE_UNLOADED}`, STUB_SAID: saidFile });
    const up = await until(() => /\[cotal-serve\]/.test(l.out()), 8_000);
    await stop(l);
    expect(up && existsSync(saidFile) && !l.out().includes("OpenCode ended after") && !l.out().includes("OpenCode exited before") && !l.out().includes(OPENCODE_UNLOADED), l.out());
  });

  // Takes the two minutes of the next check, under a name of its own.
  const ranOut = join(root, "ran out");
  const late = launch({ COTAL_NAME: "late", STUB_VERSION: "2.6.7", STUB_DELAY: "300", ...watchersUsedUp(ranOut) });
  setTimeout(() => writeFileSync(ranOut, ""), 10_000);

  await check("OpenCode 1 starts past two minutes, though its server answers nothing until then, and reports the wait", async () => {
    expect(opencodeBootTimeoutMs(1) === 400_000 && opencodeBootTimeoutMs(2) === 120_000 && OPENCODE_READINESS_TIMEOUT_MS === 405_000, { readiness: OPENCODE_READINESS_TIMEOUT_MS });
    const slow = launch({ STUB_DELAY: "125" });
    const up = await until(() => /\[cotal-serve\]/.test(slow.out()) || slow.child.exitCode !== null, 140_000);
    const ready = /\[cotal-serve\]/.test(slow.out());
    await stop(slow);
    expect(up && ready && slow.out().includes(OPENCODE_SLOW_START_NOTICE), { up, ready, out: slow.out() });
  });

  await check("when the last file watcher went during the start, the timeout names that", async () => {
    const exited = await until(() => late.child.exitCode !== null, 20_000);
    expect(exited && late.child.exitCode === 1 && late.out().endsWith(`[cotal-connector] ${FILE_WATCHERS_USED_UP}\n`) && !late.out().includes("session not ready"), late.out());
    expect(FILE_WATCHERS_USED_UP.length <= 240, FILE_WATCHERS_USED_UP.length);
  });

  await check("a model that OpenCode doesn't offer and one of a provider without a sign-in are refused in words of their own", async () => {
    const wrong = launch({ STUB_MODEL_MISSING: "1", COTAL_MODEL: "trial/not-a-model" });
    expect(await wrong.exited === 1 && wrong.out().includes("OpenCode doesn't offer model \"trial/not-a-model\" in this agent's folder. To see models, run `cotal models -H opencode` (model)"), wrong.out());
    const signedOut = launch({ STUB_SIGNED_OUT: "1", COTAL_MODEL: "trial/a-model" });
    expect(await signedOut.exited === 1 && signedOut.out().includes("OpenCode isn't signed in to trial, so it can't use model \"trial/a-model\". Run `opencode auth login`, then start the agent again (model)"), signedOut.out());
  });

  await check("Stop during an OpenCode 1 boot reaps the server", async () => {
    const starting = launch({ STUB_DELAY: "300" });
    const started = await until(() => liveServes() === 1, 8_000);
    await stop(starting);
    expect(started && liveServes() === 0 && !starting.out().includes("session not ready"), starting.out());
  });

  await check("boot timeout is a complete bounded diagnostic and retains output across retries", async () => {
    const before = readdirSync(bootDir).filter((f) => /^probe\.[0-9a-f]{32}\.log$/.test(f));
    const hung = launch({ STUB_VERSION: "2.6.7", STUB_DELAY: "300" });
    const exited = await until(() => hung.child.exitCode !== null, 130_000);
    const diagnostic = hung.out().split("\n").find((line) => line.startsWith("[cotal-connector]"));
    const after = readdirSync(bootDir).filter((f) => /^probe\.[0-9a-f]{32}\.log$/.test(f));
    expect(exited && hung.child.exitCode === 1, { exited, code: hung.child.exitCode, out: hung.out() });
    expect(Boolean(diagnostic && diagnostic.includes("after 120s") && [...diagnostic].length <= 240 && diagnostic.endsWith("then launch again.")), { diagnostic });
    expect(after.length === before.length + 1 && before.every((f) => after.includes(f)), { before, after });
    const latest = after.find((f) => !before.includes(f))!;
    expect(readFileSync(join(bootDir, latest), "utf8").includes(diagnostic!), { latest, diagnostic });
  });

  await check("two launches of one name started together: one is refused, one serve runs", async () => {
    const a = launch(), b = launch();
    const settled = await until(() => (a.child.exitCode !== null) !== (b.child.exitCode !== null) && /\[cotal-serve\]/.test(a.out() + b.out()), 8_000);
    const refused = [a, b].filter((l) => l.child.exitCode === 1 && /already running/.test(l.out()));
    const serves = liveServes();
    const survivor = [a, b].find((l) => l.child.exitCode === null);
    expect(settled && refused.length === 1 && serves === 1 && survivor !== undefined, { settled, refused: refused.length, serves });
    await stop(survivor!);
  });

  await check("once that launcher stops, the next launch of the name comes up", async () => {
    const c = launch();
    const up = await until(() => /\[cotal-serve\]/.test(c.out()), 8_000);
    const serves = liveServes();
    await stop(c);
    expect(up && serves === 1, { up, serves, out: c.out().slice(0, 200) });
  });

  await check("a claim left by a launcher that died does not refuse the next launch", async () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    mkdirSync(agentHome, { recursive: true });
    writeFileSync(join(agentHome, "launch.lock"), `${JSON.stringify({ pid: gone, start: "0", nonce: "gone", ts: Date.now() })}\n`);
    const d = launch();
    const up = await until(() => /\[cotal-serve\]/.test(d.out()), 8_000);
    await stop(d);
    expect(up, { up, out: d.out().slice(0, 200) });
  });
} finally {
  // A launcher stops its serve on SIGTERM. A serve whose launcher is gone, which a red first cell
  // leaves, is stopped by the pid it recorded.
  for (const l of launchers) if (l.exitCode === null && l.signalCode === null) l.kill("SIGTERM");
  await until(() => launchers.every((l) => l.exitCode !== null || l.signalCode !== null), 8_000);
  if (existsSync(agentHome))
    for (const f of readdirSync(agentHome).filter((f) => /^serve(?:\.[0-9a-f]{32})?\.pid$/.test(f))) {
      const pid = Number(readFileSync(join(agentHome, f), "utf8"));
      if (alive(pid)) process.kill(pid, "SIGTERM");
    }
  for (const l of launchers) if (l.exitCode === null && l.signalCode === null) l.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nopencode-launch-claim.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 16) process.exitCode = 1;
