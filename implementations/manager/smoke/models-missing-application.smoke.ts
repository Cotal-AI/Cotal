/**
 * `cotal models` with applications that are not installed on the manager's host.
 *
 * The real binary runs as a subprocess against a real manager on a loopback broker. The suite builds
 * the PATH the manager reads: one directory holding the programs of the applications it installs.
 * Each fixture connector names its program in `requires`, as the shipped connectors do, so the
 * manager's own PATH lookup decides which applications are installed. No product code is replaced.
 *
 * An application whose program is not on PATH has no catalog to list. It is reported with
 * `supported: false` and the reason in `unavailable`, is not a failed read and adds no warning.
 * So is an installed one whose agents a Manager can't start on this system.
 * A logged-out or broken application whose program is installed stays a failed read: exit 4 with one
 * `MODEL_CATALOG_UNREADABLE` warning naming it. A catalog read that throws the same words as the
 * PATH reason is still a failed read, because the manager decides from its own lookup, not the text.
 * Naming an application that is not installed with `--harness` is still refused, exit 2.
 * When no application lists a catalog, the plain report says so in one sentence that names them.
 *
 * Run: pnpm smoke:models-missing-application   (build first; this drives bin/cotal.ts, which imports dist)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSpaceAuth, isReachable, mintCreds, newIdentity, registry, serverConfig, setupSpaceStreams, type Connector, type ModelCatalog } from "@cotal-ai/core";
import { authDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, emitSentinel, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";

const TSX = join(import.meta.dirname, "..", "..", "..", "node_modules", ".bin", "tsx");
const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, observed?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${observed === undefined ? "" : ` ${JSON.stringify(observed).slice(0, 1500)}`}`); }
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home");
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "xdg");
process.env.DO_NOT_TRACK = "1";

// The applications this computer has: one directory on the manager's PATH with their programs.
const apps = join(dir, "apps");
mkdirSync(apps);
const program = (name: string): void => {
  const file = process.platform === "win32" ? join(apps, `${name}.cmd`) : join(apps, name);
  writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o700 });
};
process.env.PATH = [apps, process.env.PATH ?? ""].join(delimiter);
const absentProgram = (tag: string) => `cotal-fixture-${tag}-${randomUUID().slice(0, 8)}`;

const fixture = (name: string, requires: string, listModels: () => ModelCatalog, unmanagedOn?: Connector["unmanagedOn"]): Connector =>
  ({ kind: "connector", name, requires: [requires], buildLaunch: () => ({ command: requires, args: [] }), listModels, unmanagedOn });
const ABSENT_A = absentProgram("absent-a"), ABSENT_B = absentProgram("absent-b");
for (const name of ["mm-present-bin", "mm-limited-bin", "mm-broken-bin", "mm-mimic-bin"]) program(name);
registry.register(
  fixture("mm-present", "mm-present-bin", () => ({ source: "fixture catalog", models: [{ id: "mm-model" }] })),
  fixture("mm-absent-a", ABSENT_A, () => ({ models: [{ id: "never-read" }] })),
  fixture("mm-absent-b", ABSENT_B, () => ({ models: [{ id: "never-read" }] })),
  fixture("mm-limited", "mm-limited-bin", () => ({ models: [{ id: "never-read" }] }), { [process.platform as "linux"]: "never" }),
  fixture("mm-broken", "mm-broken-bin", () => { throw new Error("mm-broken is not signed in; sign in to it, then list again"); }),
  fixture("mm-mimic", "mm-mimic-bin", () => { throw new Error("mm-mimic harness needs mm-mimic-bin on PATH - not found"); }),
);

type Run = { status: number | null; stdout: string; out: string };
function cotal(args: string[], cwd: string): Promise<Run> {
  return new Promise((done) => {
    const child = spawn(TSX, [BIN, ...args], { cwd, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    child.on("close", (status) => { clearTimeout(timer); done({ status, stdout, out }); });
  });
}
type Envelope = {
  outcome: string; completeness: string; error?: { code: string; message: string };
  warnings: { code: string; target: { agent?: string } }[];
  result: { items: { agent: string; supported: boolean; models: { id: string }[]; unavailable?: string; error?: string }[] } | null;
};
const envelope = (run: Run): Envelope | undefined => { try { return JSON.parse(run.stdout) as Envelope; } catch { return undefined; } };
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const unreadable = (env: Envelope | undefined) => (env?.warnings ?? []).filter((w) => w.code === "MODEL_CATALOG_UNREADABLE").map((w) => w.target.agent).sort();

const auth = await createSpaceAuth(`mm-${randomUUID().slice(0, 8)}`);
const space = auth.space;
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
let manager: InstanceType<typeof Manager> | undefined;
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = await isReachable(SERVERS); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const root = join(dir, "ws");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  saveSpaceAuth(authDir(root), auth);
  recordMesh({ space, server: SERVERS, root, mode: "auth", ts: new Date().toISOString() });
  manager = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot: root });
  await manager.start();
  const models = (...args: string[]) => cotal(["models", "--space", space, ...args], root);

  console.log("1. two applications not installed, one installed and one installed but not signed in");
  const all = await models("--json");
  const env = envelope(all);
  const row = (agent: string) => env?.result?.items.find((item) => item.agent === agent);
  check("the read lists every application", ["mm-present", "mm-absent-a", "mm-absent-b", "mm-limited", "mm-broken", "mm-mimic"].every((agent) => row(agent)), env?.result?.items.map((item) => item.agent));
  check("an application that is not installed is supported: false with its PATH reason in unavailable and no error",
    ([["mm-absent-a", ABSENT_A], ["mm-absent-b", ABSENT_B]] as const).every(([agent, bin]) => row(agent)?.supported === false && row(agent)?.error === undefined
      && row(agent)?.unavailable?.includes(bin) === true && row(agent)?.models.length === 0),
    [row("mm-absent-a"), row("mm-absent-b")]);
  check("so is an installed one whose agents can't start on this system", row("mm-limited")?.supported === false && row("mm-limited")?.error === undefined && row("mm-limited")?.unavailable?.startsWith("Cotal can't run mm-limited agents on ") === true, row("mm-limited"));
  check("an installed application still lists its catalog", row("mm-present")?.supported === true && row("mm-present")?.models[0]?.id === "mm-model", row("mm-present"));
  check("an installed application that is not signed in is still a failed read", row("mm-broken")?.error?.includes("not signed in") === true, row("mm-broken"));
  check("a catalog read that throws the PATH words is still a failed read: the manager decides from its own lookup",
    row("mm-mimic")?.error === "mm-mimic harness needs mm-mimic-bin on PATH - not found" && row("mm-mimic")?.unavailable === undefined, row("mm-mimic"));
  check("the read stays partial, exit 4, because of the failed reads", all.status === 4 && env?.outcome === "partial" && env.error?.code === "OPERATION_PARTIAL", { status: all.status });
  check("MODEL_CATALOG_UNREADABLE names only the failed reads, never an application that is not installed",
    JSON.stringify(unreadable(env)) === JSON.stringify(["mm-broken", "mm-mimic"]), unreadable(env));
  check("the partial message counts only the failed reads", /2 of 6 model catalogs could not be read/.test(all.stdout), all.stdout.slice(-600));

  console.log("2. only applications that are installed or not installed: a complete read");
  registry.unregister("connector", "mm-broken");
  registry.unregister("connector", "mm-mimic");
  const clean = await models("--json");
  const cleanEnv = envelope(clean);
  check("with the rest installed and readable, missing applications leave the read complete, exit 0, with no warning",
    clean.status === 0 && cleanEnv?.outcome === "ok" && cleanEnv.completeness === "complete" && cleanEnv.warnings.length === 0 && cleanEnv.error === undefined,
    { status: clean.status, warnings: cleanEnv?.warnings, items: cleanEnv?.result?.items });
  const human = await models("--plain");
  const text = strip(human.out);
  check("the report shows each missing application's reason and no unreadable catalog",
    human.status === 0 && text.includes(ABSENT_A) && text.includes(ABSENT_B) && !/Catalog unreadable|could not be read/.test(text),
    { status: human.status, out: text.slice(-900) });

  console.log("3. --harness names an application that is not installed");
  const named = await models("--harness", "mm-absent-a", "--json");
  const namedEnv = envelope(named);
  check("naming an application that is not installed is still refused, exit 2, LIFECYCLE_BLOCKED, with its PATH reason",
    named.status === 2 && namedEnv?.outcome === "refused" && namedEnv.error?.code === "LIFECYCLE_BLOCKED" && namedEnv.error.message.includes(ABSENT_A),
    { status: named.status, stdout: named.stdout.slice(-600) });

  console.log("4. no application installed");
  registry.unregister("connector", "mm-present");
  registry.unregister("connector", "mm-limited");
  const none = await models("--json");
  const noneEnv = envelope(none);
  check("with every application missing the read is complete, exit 0, every row supported: false with its reason and no warning",
    none.status === 0 && noneEnv?.completeness === "complete" && noneEnv.warnings.length === 0 && (noneEnv.result?.items.length ?? 0) === 2
      && noneEnv.result!.items.every((item) => item.supported === false && item.unavailable !== undefined && item.error === undefined),
    { status: none.status, stdout: none.stdout.slice(-900) });
  const noneHuman = await models("--plain");
  const noneText = strip(noneHuman.out).replace(/\s+/g, " ");
  const sentence = "None of the 2 applications this manager knows listed a model catalog: mm-absent-a, mm-absent-b. The reason for each is shown above.";
  check("with every application missing the plain report says so in one sentence naming them, after their rows",
    noneHuman.status === 0 && noneText.includes(sentence) && noneText.indexOf(sentence) > noneText.lastIndexOf(ABSENT_B),
    { status: noneHuman.status, out: noneText.slice(-900) });
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally {
  await manager?.stop({ withAgents: true }).catch(() => {});
  broker.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
const EXPECTED_CELLS = 14;
if (passed + failed !== EXPECTED_CELLS) { console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CELLS} cells`); failed++; }
console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
