/**
 * Herdr runtime END-TO-END: a real JWT-auth broker + a real Manager running `--runtime herdr` +
 * a real agent PROCESS that joins mesh presence from inside a Herdr pane — and then the manager is
 * KILLED to prove the agent outlives it.
 *
 * Run: pnpm smoke:herdr-e2e:live   (needs nats-server, node and herdr >= 0.8.0 on PATH, and for claim 5
 * OpenCode 2 on PATH and named in COTAL_OPENCODE_BIN)
 *
 * The unit suite (extensions/herdr/smoke.ts) proves the driver's contract with herdr using `sleep`
 * as a payload. That is not the same as proving Cotal works on top of it, and the gap is exactly
 * where this integration's headline claims live:
 *
 *   1. A real agent reaches mesh PRESENCE from inside a herdr pane.
 *   2. SIGKILLing the manager does NOT take the agent down. This is the entire reason to use this
 *      runtime. It is checked by killing a real manager process, not by inspecting the process
 *      tree: herdr's server is spawned `detached`, so it IS a child of the manager until the
 *      manager exits and then reparents to init. Ancestry at time T says nothing about T+1.
 *   3. The agent's REAL minted credential never reaches herdr — not its records, not the pane's
 *      scrollback. (The unit suite checks this with a synthetic canary; here it is the real seed.)
 *   4. The next manager takes the agent back, also when it runs on the built-in runtime, and can end it. That closes the
 *      pane and leaves no stray process.
 *   5. The same holds for a real OpenCode seat, whose host runs a server and a terminal page beside itself. It takes no
 *      turn, so it needs no model.
 *
 * Everything created is recorded at creation time and torn down by that exact identity.
 */
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity, isReachable } from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths, authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import * as herdr from "../../extensions/herdr/src/driver.js";
import { bootDeliveryDaemon } from "../../implementations/manager/smoke/_boot-delivery.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const SPACE = `he2e${randomUUID().slice(0, 6)}`;
const HERDR_SESSION = `cotal-${SPACE}`;
const OPENCODE = process.env.COTAL_OPENCODE_BIN;
const SEATS = OPENCODE ? ["hagent", "oagent"] : ["hagent"];
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean> | boolean, ms = 20_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return true; await wait(250); }
  return false;
}
/** The programs that run in process group `group`, by pid. */
const programsOf = (group: number): Map<number, string> => new Map(execFileSync("ps", ["-A", "-ww", "-o", "pid=,pgid=,stat=,args="], { encoding: "utf8" }).split("\n")
  .map((line) => /^\s*(\d+)\s+(\d+)\s+([^ZX\s]\S*)\s+(.*)$/.exec(line))
  .flatMap((row) => row && Number(row[2]) === group ? [[Number(row[1]), row[4]!] as const] : []));
const alive = (pid: number): boolean => {
  try { execFileSync("ps", ["-p", String(pid)], { stdio: "ignore" }); return true; } catch { return false; }
};

if (!herdr.available()) {
  const found = herdr.versionText();
  console.log(`• herdr e2e SKIPPED — needs herdr >= ${herdr.MIN_HERDR.join(".")}${found ? ` (found "${found}")` : " (not on PATH)"}`);
  console.log("  NOTE: this suite proves nothing when skipped.");
  process.exit(0);
}
try { execFileSync("nats-server", ["--version"], { stdio: "ignore" }); }
catch {
  console.log("• herdr e2e SKIPPED — nats-server not on PATH");
  console.log("  NOTE: this suite proves nothing when skipped.");
  process.exit(0);
}

// ── recorded identities, for teardown by exact name ────────────────────────────
let srvPid: number | undefined;
let mgrPid: number | undefined;
let realMgrPid: number | undefined;
let scratch: string | undefined;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (mgrPid !== undefined) { try { process.kill(mgrPid, "SIGKILL"); } catch { /* gone */ } }
  if (realMgrPid !== undefined) { try { process.kill(realMgrPid, "SIGKILL"); } catch { /* gone */ } }
  try { herdr.stopSession(HERDR_SESSION); } catch { /* not running */ }
  try { execFileSync("herdr", ["session", "delete", HERDR_SESSION], { stdio: "ignore" }); } catch { /* gone */ }
  if (srvPid !== undefined) { try { process.kill(srvPid); } catch { /* gone */ } }
  if (scratch) { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } }
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { cleanup(); process.exit(130); });
process.on("uncaughtException", (err) => { console.error("\n✗ UNCAUGHT:", err); cleanup(); process.exit(1); });

console.log(`\n── herdr e2e: space ${SPACE} ─────────────\n`);

// ── a real broker on an ephemeral port (NEVER the live :4222 mesh) ─────────────
const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const auth = await createSpaceAuth(SPACE);
scratch = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}herdr-e2e-`));
const workspaceRoot = join(scratch, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
writeFileSync(join(workspaceRoot, ".cotal", "agents", "hagent.md"), `---\nname: hagent\nrole: worker\n---\n`);
// The OpenCode seat's model is one that nothing answers for. It is never asked. The folder's own settings name it, because the
// manager refuses a persona's model that OpenCode doesn't list everywhere.
writeFileSync(join(workspaceRoot, ".cotal", "agents", "oagent.md"), `---\nname: oagent\nrole: worker\n---\n`);
writeFileSync(join(workspaceRoot, "opencode.json"), JSON.stringify({
  $schema: "https://opencode.ai/config.json", autoupdate: false, model: "none/none",
  provider: { none: { npm: "@ai-sdk/openai-compatible", name: "None", options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "none" }, models: { none: { name: "None" } } } },
}));
writeFileSync(join(scratch, "server.conf"), serverConfig(auth, [auth], {
  transport: { kind: "plaintext" }, port: PORT, storeDir: join(scratch, "js"),
}));
const srv = spawn("nats-server", ["-c", join(scratch, "server.conf")], { stdio: "ignore" });
teardownOnSignal(srv);
srvPid = srv.pid;
check("broker started on an ephemeral port, not the live mesh", srvPid !== undefined && PORT !== 4222);
check("broker reachable", await until(() => isReachable(SERVERS), 20_000));
const provId = newIdentity();
await setupSpaceStreams({ servers: SERVERS, space: SPACE, creds: await mintCreds(auth, provId, "provisioner") });
check("space streams provisioned", true);
// The next manager registers only after this daemon has proved that the killed one's connections are gone.
const delivery = await bootDeliveryDaemon({ space: SPACE, servers: SERVERS, auth, reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity });

const STUB = join(process.cwd(), "implementations", "manager", "smoke", "e2e-stub.mjs");
check("agent stub present", existsSync(STUB), STUB);
const CANARY = `e2e-control-token-${randomUUID().slice(0, 8)}`;

// ── a real Manager, in its OWN process so it can be killed ────────────────────
let ready: Record<string, unknown> | undefined;
let childErr = "";
function startManager(more: Record<string, string> = {}) {
  ready = undefined;
  childErr = "";
  const child = spawn(process.execPath, [
    join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"),
    join(process.cwd(), "bin", "smoke", "herdr-e2e-manager-child.mjs"),
  ], {
    env: {
      ...process.env,
      HE2E_SPACE: SPACE, HE2E_SERVERS: SERVERS, HE2E_WORKSPACE: workspaceRoot,
      HE2E_STUB: STUB, HE2E_CANARY: CANARY, ...more,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  mgrPid = child.pid;
  child.stdout.on("data", (b: Buffer) => {
    for (const line of b.toString().split("\n")) {
      const m = /^HE2E_READY (.*)$/.exec(line.trim());
      if (m) ready = JSON.parse(m[1]!);
    }
  });
  child.stderr.on("data", (b: Buffer) => { childErr += b.toString(); });
  return child;
}
startManager();
check("manager process spawned", mgrPid !== undefined);
const gotReady = await until(() => ready !== undefined, OPENCODE ? 210_000 : 90_000);
check("manager started an agent and reported ready", gotReady, childErr.slice(-600));
if (!gotReady) { cleanup(); console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(1); }

check("startAgent resolved ok (agent reached REAL mesh presence from inside a herdr pane)",
  ready!.ok === true, ready!.detail);
const agentPid = Number(ready!.agentPid);
const paneId = String(ready!.paneId);
const terminalId = String(ready!.terminalId);
check("the agent's pid was resolved from the pane's process table", agentPid > 0, String(agentPid));
check("the pane id and terminal id were reported", paneId !== "" && terminalId !== "");

const panes = () => herdr.run(HERDR_SESSION, ["pane", "list"]).panes as Record<string, unknown>[];
check("the dedicated herdr session holds one pane for each agent", panes().length === SEATS.length, `${panes().length}`);
const [hostPid = 0, hostGroup = 0] = String(ready!.hosted).split(".").slice(-4).map(Number);
/** The OpenCode seat's host, its server and its terminal page, as far as they run. */
const hostParts = (): string => [...programsOf(hostGroup)].filter(([pid, args]) => pid === hostPid || /opencode (serve --hostname|--server http)/.test(args))
  .map(([pid]) => pid).sort((a, b) => a - b).join(" ");
const partsBefore = OPENCODE ? hostParts() : "";
if (OPENCODE)
  check("the OpenCode seat runs its host, its server and its terminal page in one process group", hostGroup > 0 && partsBefore.split(" ").length === 3,
    { hostPid, hostGroup, partsBefore, programs: [...programsOf(hostGroup).values()].map((args) => args.slice(0, 90)) });
else console.log("  • the OpenCode seat is SKIPPED — COTAL_OPENCODE_BIN is not set. NOTE: no agent here has a program of its own then.");
check("the pane carries the cotal metadata token",
  (panes()[0]?.tokens as Record<string, string> | undefined)?.cotal === HERDR_SESSION);

// ── the REAL minted credential never reaches herdr ────────────────────────────
// The SHIPPED projection, not a restated layout: P1 keys agent secrets per space
// (auth/creds/space.<hex>/), and this suite's subject is herdr secrecy, not the layout.
const credsPath = agentLifecycleSecretFilePaths(workspaceRoot, SPACE, "hagent", String(ready!.lifecycleUid)).creds;
const credsBody = existsSync(credsPath) ? readFileSync(credsPath, "utf8") : "";
const seed = /(SU[A-Z2-7]{20,})/.exec(credsBody)?.[1] ?? "";
check("positive control: the agent's creds file exists on disk", credsBody.length > 0, credsPath);
check("positive control: a real nkey seed was extracted from it", seed.length > 20, `len=${seed.length}`);
const records = JSON.stringify(herdr.run(HERDR_SESSION, ["pane", "list"]))
  + JSON.stringify(herdr.run(HERDR_SESSION, ["agent", "list"]))
  + JSON.stringify(herdr.run(HERDR_SESSION, ["pane", "process-info", "--pane", paneId]));
const scrollback = execFileSync("herdr", ["--session", HERDR_SESSION, "pane", "read", paneId], { encoding: "utf8" });
// The detail below answers WHY this control failed, because the first 160 characters never could:
// the prefix has a near constant length, so the slice ends just after the launch directory and
// before the filename on every run, and three failures in a row said nothing about whether
// `launch.mjs` was present further on (#2249). `squeezed` is the same read with every whitespace
// run removed, so a token the pane soft wrapped still matches there: squeezed true with raw false
// is a wrapping problem and the fix is to normalise before matching, while both false means the
// pane read genuinely lacks the launcher, which would also undercut the four secrecy cells below.
// The three booleans settle that on their own, so the printed text stays the same bounded head this
// already emitted: this suite's subject is that the scrollback carries no token and no seed, and a
// detail that dumped more of it would copy a real secrecy failure straight into the CI log.
const squeezed = scrollback.replace(/\s+/g, "");
// The three booleans above answered it on 2026-09-30: `raw: false, squeezed: true`, so the pane soft
// wrapped `launch.mjs` and the raw read was never the right haystack. Both the control and the two
// scrollback secrecy cells match the squeezed read from here on. The secrecy cells matter more than
// the control did: a seed or token the pane wrapped would have missed a raw `includes` and read as
// ABSENT, which is this suite's headline claim passing for the one reason that would make it false.
// Neither needle carries whitespace (`CANARY` is `e2e-control-token-<hex>`, the seed is `SU[A-Z2-7]+`),
// so squeezing the haystack can only find more, never less.
check("positive control: scrollback is readable and shows the launcher", squeezed.includes("launch.mjs"),
  { chars: scrollback.length, raw: scrollback.includes("launch.mjs"), squeezed: squeezed.includes("launch.mjs"),
    head: scrollback.slice(0, 160) });
check("herdr records do NOT contain the control token", !records.includes(CANARY));
check("pane scrollback does NOT contain the control token", !squeezed.includes(CANARY));
check("herdr records do NOT contain the agent's nkey seed", seed.length > 20 && !records.includes(seed));
check("pane scrollback does NOT contain the agent's nkey seed", seed.length > 20 && !squeezed.includes(seed));

// ── THE headline claim: kill the manager, the agent lives ─────────────────────
console.log("\n  … SIGKILL the manager and watch the agent:\n");
// `child.pid` is the tsx WRAPPER; the Manager lives in the process the child reports as
// managerPid. Killing only the wrapper leaves a live orphaned manager — which, since the
// manager stopped ending its process over a lost liveness lease, serves forever and holds
// this suite's stdio pipes open, so the suite goes green and then never exits (the CI hang).
// The survival claim is only about the REAL manager dying, so kill and assert on that pid.
realMgrPid = Number(ready!.managerPid);
check("the child reported the real manager pid", realMgrPid > 0, String(ready!.managerPid));
check("the agent is running before the kill", alive(agentPid));
process.kill(realMgrPid, "SIGKILL");
try { process.kill(mgrPid!, "SIGKILL"); } catch { /* wrapper already followed its child down */ }
const managerDead = await until(() => !alive(realMgrPid!), 15_000);
mgrPid = undefined; // no longer ours to kill in teardown
realMgrPid = undefined;
check("the manager process is really dead", managerDead);
// Give any process-group signal that WOULD have killed the agent time to land.
await wait(3_000);
check("the agent SURVIVED the manager being killed", alive(agentPid), `pid ${agentPid}`);
if (OPENCODE) check("so did all three of the OpenCode seat", hostParts() === partsBefore, { partsBefore, now: hostParts() });
check("their panes are still live in the herdr session", panes().length === SEATS.length, `${panes().length} panes`);
check("terminalState still reports the agent running", herdr.terminalState(HERDR_SESSION, terminalId) === "running");

// ── and the next manager takes it back ────────────────────────────────────────
const before = ready!;
const lifecycleUid = String(before.lifecycleUid);
// A successor started while the dead manager's lease still stands is refused and exits, so it is started again.
for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
  const next = startManager({ HE2E_TAKE_BACK: SEATS.join(",") });
  await until(() => ready !== undefined || next.exitCode !== null, 90_000);
  if (ready || !/already serves space/.test(childErr)) break;
  await wait(2_000);
}
const taken = ready as Record<string, unknown> | undefined;
realMgrPid = Number(taken?.managerPid) || undefined;
check("the next manager, on the built-in runtime, has the same agent again",
  taken?.lifecycleUid === lifecycleUid && taken.status === "running" && String(taken.reference).startsWith(`${terminalId}.${agentPid}.`),
  taken ? { taken, before: { lifecycleUid, terminalId, agentPid } } : childErr.slice(-900));
if (OPENCODE) check("and the same OpenCode seat", hostGroup > 0 && taken?.hosted === before.hosted, { taken: taken?.hosted, before: before.hosted });
check("it started no second one", panes().length === SEATS.length && alive(agentPid), `${panes().length} panes`);
if (realMgrPid) process.kill(realMgrPid, "SIGUSR2");
check("the panes close when that manager ends the agents", await until(() => panes().length === 0, 15_000), `${panes().length}`);
check("the agent process exits with its pane", await until(() => !alive(agentPid), 15_000), `pid ${agentPid}`);
if (OPENCODE)
  check("and the OpenCode seat's host, server and terminal page all exit with theirs", await until(() => programsOf(hostGroup).size === 0, 15_000),
    [...programsOf(hostGroup).values()].map((args) => args.slice(0, 90)));

console.log(`\n────────────────────────────────────────────────`);
console.log(`\n${pass} passed, ${fail} failed  (${pass + fail} cells ran)\n`);
await delivery.stop();
cleanup();
// Exit explicitly: a verdict has been printed and teardown has run, so nothing a leaked
// handle might still reference is allowed to keep this process (and a CI job) alive.
process.exit(fail > 0 ? 1 : 0);
