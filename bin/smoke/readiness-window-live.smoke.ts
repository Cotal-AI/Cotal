/**
 * LIVE e2e for the launch readiness window (#159 B1): a REAL broker, a REAL in-process manager
 * (real pty runtime), and a spawned agent that deliberately takes ~7s to JOIN the mesh — past
 * requestControl's 5s op default, inside the manager's ~30s readiness backstop. The manager only
 * replies on the real outcome (the join), so each launch client must outlive it; before the fix
 * both doors here died client-side ("TIMEOUT") while the launch proceeded:
 *
 *  A. `MeshAgent.spawn` (connector-core — the MCP `cotal_spawn` door) → `start` op → real success
 *     reply arrives AFTER the 5s default would have given up.
 *  B. `launchAgent` (cli — `cotal spawn -f` onto a running mesh) → admin `launch` op → same.
 *
 * Open mode (authed control is covered by smoke:control-auth); COTAL_HOME sandboxed; kills only
 * the PIDs it spawns. Needs nats-server on PATH.
 * Run: pnpm smoke:readiness:live   (build first — imports @cotal-ai/* dist)
 */
import { execFile, spawn as spawnProc, type ChildProcess } from "node:child_process";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { nodePty } from "../../implementations/cli/smoke/_console-pty.js";

/** Resolve once the child has actually exited (or immediately if it already has); bounded by ms. */
const awaitExit = (p: ChildProcess, ms = 5000): Promise<void> =>
  new Promise((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r();
    p.once("exit", () => r());
    setTimeout(r, ms).unref?.();
  });

const home = mkdtempSync(join(tmpdir(), "cotal-readiness-home-"));
process.env.COTAL_HOME = home;
// This Manager keeps its seat records here. In the real home their `.cotal` would stand above later scratch folders.
process.env.COTAL_SEAT_ROOT = join(home, "seats");

const { probeConnect, registry, CotalEndpoint, EpEnvelopeError, GOAL_ENTITY_RUNNING_DETAIL_KIND, EP_BIND_REFUSED, EP_UNANSWERED, BIND_SPLIT_REISSUES } = await import("@cotal-ai/core");
const { clearCurrent, getCurrent, recordMesh, setCurrent } = await import("@cotal-ai/workspace");
const { launchAgent, START_TIMEOUT_MS } = await import("@cotal-ai/cli");
const { MeshAgent, SPAWN_TIMEOUT_MS, cotalToolSpecs } = await import("@cotal-ai/connector-core");
const { Manager } = await import("@cotal-ai/manager");
import type { Connector, EpServeContext } from "@cotal-ai/core";

let pass = 0;
const kids: ChildProcess[] = [];
let releaseBroker: (() => void) | undefined;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = "readiness-e2e";
// Past the 5s op default (what the old clients died at), inside the ~30s readiness backstop with
// room for a slow CI child boot. The join is the LOWER bound on the reply time, so a slow runner
// only moves the reply further past 5s — the safe direction.
const JOIN_DELAY_MS = 7_000;

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-readiness-ws-"));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
writeFileSync(
  join(workspaceRoot, ".cotal", "agents", "slowpoke.md"),
  "---\nname: slowpoke\nrole: sleeper\n---\nYou boot slowly.\n",
);

// The slow connector: a REAL child that sleeps JOIN_DELAY_MS, then joins presence under the
// manager-assigned id as a real endpoint — the readiness wait resolves "started" on that join.
const coreDist = join(import.meta.dirname, "..", "..", "packages", "core", "dist", "index.js");
const CHILD = [
  "const{pathToFileURL}=require('node:url');",
  "setTimeout(()=>{import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent',meta:{'ai.cotal.manager.instance':process.env.COTAL_MANAGER_INSTANCE}}});",
  "ep.on('error',()=>{});await ep.start();",
  "setInterval(()=>{},1000);});},Number(process.env.JOIN_DELAY_MS));",
].join("");
const slowCon: Connector = {
  kind: "connector",
  name: "slow-e2e",
  requires: ["node"],
  buildLaunch: (o) => ({
    command: "node",
    args: ["-e", CHILD],
    env: {
      PATH: process.env.PATH ?? "",
      CORE_DIST: coreDist,
      JOIN_DELAY_MS: String(JOIN_DELAY_MS),
      COTAL_SPACE: o.space,
      COTAL_SERVERS: o.servers ?? "",
      COTAL_ID: o.id ?? "",
      COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "",
      COTAL_NAME: o.name,
    },
  }),
};
registry.register(slowCon);

// The measured jcode shape: the private Harness API is still alive while its first readiness turn
// waits on provider work, so presence lands after the manager's generic 30s backstop but before the
// connector's declared boot budget. The manager must honor the connector's explicit window rather
// than label that live launch uncertain and invite an operator to stop it (#827).
const JCODE_JOIN_DELAY_MS = 3_000;
const JCODE_READINESS_WINDOW_MS = 4_000;
const jcodeSlowCon: Connector = {
  kind: "connector",
  name: "jcode-slow-e2e",
  requires: ["node"],
  readinessTimeoutMs: JCODE_READINESS_WINDOW_MS,
  buildLaunch: (o) => ({
    command: "node",
    args: ["-e", CHILD],
    env: {
      PATH: process.env.PATH ?? "",
      CORE_DIST: coreDist,
      JOIN_DELAY_MS: String(JCODE_JOIN_DELAY_MS),
      COTAL_SPACE: o.space,
      COTAL_SERVERS: o.servers ?? "",
      COTAL_ID: o.id ?? "",
      COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "",
      COTAL_NAME: o.name,
    },
  }),
};
registry.register(jcodeSlowCon);

// The GHOST connector: a real child that stays alive and NEVER registers presence. This is the
// shape a connector whose boot outruns the readiness window presents to the manager (#605), and it
// is the only way to drive the `uncertain` backstop rather than the join or the exit.
const ghostCon: Connector = {
  kind: "connector",
  name: "ghost-e2e",
  requires: ["node"],
  buildLaunch: () => ({ command: "node", args: ["-e", "console.log('ghost terminal ready'); setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }),
};
registry.register(ghostCon);

async function checkStartingAttach(instance: string): Promise<void> {
  const cli = join(import.meta.dirname, "..", "dist", "cotal.js");
  const outside = mkdtempSync(join(tmpdir(), "cotal-readiness-outside-"));
  const otherRoot = join(outside, "other");
  mkdirSync(otherRoot);
  const otherSpace = "readiness-alternate";
  const otherServer = `nats://127.0.0.1:${await freePort()}`;
  const selected = getCurrent();
  const name = "pending-attach";
  const env = { PATH: process.env.PATH ?? "", HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
  try {
    recordMesh({ space: otherSpace, server: otherServer, root: otherRoot, mode: "open", ts: new Date().toISOString() });
    setCurrent(otherSpace);
    const { stdout: receipt } = await promisify(execFile)(process.execPath, [cli, "spawn", "ghostspawn", "-d", "--no-events", "--harness", "ghost-e2e",
      "--name", name, "--space", SPACE, "--server", SERVER, "--plain"], { cwd: outside, env, timeout: 30_000 });
    ok("detached spawn exits 0 with an Agent starting receipt", receipt.includes("Agent starting"), receipt);
    const printed = /Attach to it: `((?:pnpm )?cotal attach [^`]+)`/.exec(receipt)?.[1];
    const args = printed?.replace(/^(?:pnpm )?cotal /, "").split(" ") ?? [];
    ok("the starting receipt keeps the seat, space, explicit broker and accepting manager",
      args.join(" ") === `attach ${name} --space ${SPACE} --server ${SERVER} --on ${instance}`, printed);
    const attached = await new Promise<{ code: number; out: string }>((resolve) => {
      const child = nodePty([cli, ...args], { cwd: outside, env });
      let out = "", detached = false;
      const timer = setTimeout(() => child.kill(), 15_000);
      child.onData((data) => {
        out += data;
        if (!detached && out.includes("ghost terminal ready")) { detached = true; child.write("\x1d"); }
      });
      child.onExit(({ exitCode }) => { clearTimeout(timer); resolve({ code: exitCode, out }); });
    });
    ok("the copied attach opens the pending seat from another selected space", attached.code === 0 && attached.out.includes(`attached to ${name}`) && attached.out.includes("ghost terminal ready"), attached);
  } finally {
    if (selected === undefined) clearCurrent(); else setCurrent(selected);
    rmSync(outside, { recursive: true, force: true });
  }
}

// The OPERATOR connector: the ghost's child, whose launch with `pick: ""` waits for the operator at a
// screen the connector names, as Claude waits at its session picker for a resume with no id. With
// `exit: ""` the child exits at once.
const operatorCon: Connector = {
  kind: "connector",
  name: "operator-e2e",
  requires: ["node"],
  waitsForOperator: (options) => (options?.pick === "" ? "the fixture picker" : undefined),
  buildLaunch: (o) => ({ command: "node", args: ["-e", o.launchOptions?.exit === "" ? "process.exit(3)" : "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }),
};
registry.register(operatorCon);

/** A Manager that does not take class-queue spawn or launch while it still answers describe and serves its own instance rail. The
 *  product's own trigger for that is an inventory with no available agent application (SeatLaunch.classSpawnEnabled), which both Managers
 *  in this process would share, since they read one connector registry. So the cell overrides the two members that decide it, the status
 *  report and the class subscription, and shows first that the override took effect before it relies on it. The real trigger is covered
 *  elsewhere: harness-boot.smoke.ts ("missing-only inventory skips class spawn" and the discovery cells after it) for the inventory, and
 *  no-execution-participant.smoke.ts for a control instance that holds no class spawn row on the broker. Nothing in shipped source changes. */
class NoClassSpawnManager extends Manager {
  protected override classSpawnEnabled(): boolean { return false; }
  protected override omitClassCommands(): readonly string[] | undefined { return ["spawn", "launch"]; }
}

class AuditRefusingManager extends Manager {
  private refuseAudit = true;

  override managerServiceDefs() {
    return super.managerServiceDefs().map(def => def.command !== "inspect" ? def : { ...def, handler: (ctx: EpServeContext) => {
      if (this.refuseAudit && (ctx.request.args as { name?: string } | undefined)?.name === "unaudited") {
        this.refuseAudit = false;
        throw new EpEnvelopeError("unavailable", "the model pin read is unavailable");
      }
      return def.handler(ctx);
    } });
  }
}

let mgr: InstanceType<typeof Manager> | undefined;
let otherManager: InstanceType<typeof Manager> | undefined;
let driver: InstanceType<typeof MeshAgent> | undefined;
let ep: InstanceType<typeof CotalEndpoint> | undefined;
try {
  console.log("readiness:live first-line");
  const brokerStore = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}readiness-js-`));
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(PORT), "-js", "-sd", brokerStore], { stdio: "ignore" });
  kids.push(broker);
  releaseBroker = teardownOnSignal(broker, brokerStore);
  for (let i = 0; i < 50; i++) {
    if ((await probeConnect(SERVER, { timeoutMs: 400 })).ok) break;
    await sleep(100);
  }
  recordMesh({ space: SPACE, server: SERVER, root: workspaceRoot, mode: "open", ts: new Date().toISOString() });

  mgr = new AuditRefusingManager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot });
  await mgr.start();

  // A — the MCP spawn door: MeshAgent.spawn against the real manager, real slow join.
  driver = new MeshAgent({
    space: SPACE, name: "driver", servers: SERVER, kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [],
  });
  driver.start();
  for (let i = 0; i < 100 && !driver.connected; i++) await sleep(100);
  ok("driver (MeshAgent) connected", driver.connected);
  {
    const t0 = Date.now();
    const reply = await driver.spawn("slowpoke", undefined, { agent: "slow-e2e", events: false });
    const elapsed = Date.now() - t0;
    ok("MeshAgent.spawn succeeds on the REAL join outcome", reply.ok === true, reply);
    ok(`...which arrived past the old 5s default (${elapsed}ms, window ${SPAWN_TIMEOUT_MS}ms)`, elapsed > 5_000 && elapsed < SPAWN_TIMEOUT_MS, elapsed);
    ok("...and reports the spawned identity", (reply.data as { name?: string })?.name === "slowpoke", reply.data);
  }

  {
    writeFileSync(join(workspaceRoot, ".cotal", "agents", "unaudited.md"), "---\nname: unaudited\n---\nA fixture seat.\n");
    const specs = cotalToolSpecs(driver.config);
    const tool = specs.find(t => t.name === "cotal_spawn")!;
    const reply = await tool.run(driver, driver.config, { name: "unaudited", agent: "slow-e2e", model: "gpt-6.2-sol", events: false });
    ok("a joined spawn whose model audit fails explains the duplicate risk and names the inspect tool",
      !reply.isError && reply.structured?.status === "partial" && reply.structured.joined === true &&
      reply.text.endsWith("It is running, so spawning it again would start a second agent. To check which model it runs, inspect it with cotal_invoke on the manager endpoint."), reply);
    const inspect = specs.find(t => t.name === "cotal_invoke")!;
    const row = await inspect.run(driver, driver.config, { endpoint: "manager", command: "inspect", args: { name: "unaudited" } });
    ok("the suggested inspect reads the running seat's recorded model", !row.isError && row.text.includes('"model": "gpt-6.2-sol"'), row);
  }

  // B — the manifest launch door: `spawn -f`'s launchAgent against the same manager.
  const runId = "readiness01";
  mkdirSync(join(workspaceRoot, ".cotal", "run"), { recursive: true });
  writeFileSync(
    join(workspaceRoot, ".cotal", "run", `${runId}.json`),
    JSON.stringify({
      apiVersion: "cotal-launch/v1",
      space: SPACE,
      runId,
      agents: [{ name: "slowlaunch", agent: "slow-e2e", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "abc123" }],
    }),
  );
  ep = new CotalEndpoint({
    space: SPACE,
    servers: SERVER,
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: false,
    card: { name: "e2e-cli", kind: "endpoint" },
  });
  await ep.start();
  {
    const t0 = Date.now();
    const reply = await launchAgent(ep, runId, "slowlaunch");
    const elapsed = Date.now() - t0;
    ok("launchAgent succeeds on the REAL join outcome", reply.ok === true, reply);
    ok(`...which arrived past the old 5s default (${elapsed}ms, window ${START_TIMEOUT_MS}ms)`, elapsed > 5_000 && elapsed < START_TIMEOUT_MS, elapsed);
    ok("...and reports the spawned identity", (reply.data as { name?: string })?.name === "slowlaunch", reply.data);
  }

  // C. A Jcode seat arriving after the generic window is still a successful launch when it arrives
  // inside the connector's declared budget (#827). This is a real child and a real presence join,
  // not a constructed Manager result: the generic window is deliberately shorter than Jcode's
  // declared window, then the check observes the action terminal through the normal launch rail.
  {
    const restore = (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs;
    const GENERIC_WINDOW_MS = 1_000;
    const CLIENT_MS = 12_000;
    (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = GENERIC_WINDOW_MS;
    try {
      const jcodeRun = "readiness03";
      writeFileSync(
        join(workspaceRoot, ".cotal", "run", `${jcodeRun}.json`),
        JSON.stringify({
          apiVersion: "cotal-launch/v1",
          space: SPACE,
          runId: jcodeRun,
          agents: [{ name: "jcodeslow", agent: "jcode-slow-e2e", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "abc123" }],
        }),
      );
      const t0 = Date.now();
      const r = await ep.invokeService("manager", "launch", { runId: jcodeRun, name: "jcodeslow" }, { deadlineMs: CLIENT_MS, follow: true });
      const elapsed = Date.now() - t0;
      ok(
        "a Jcode seat that joins after the generic window but inside its declared window starts",
        r.reply.ok === true,
        { reply: r.reply, elapsed, genericWindowMs: GENERIC_WINDOW_MS, jcodeWindowMs: JCODE_READINESS_WINDOW_MS },
      );
      ok(
        "...and the successful terminal waits for the real late presence, not the generic backstop",
        elapsed >= JCODE_JOIN_DELAY_MS && elapsed < CLIENT_MS,
        elapsed,
      );
    } finally {
      (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = restore;
    }
  }

  // D. the UNCERTAIN backstop carries the MANAGER's guidance, not core's generic line (#605).
  //
  // WHY THIS CELL EXISTS. The backstop's operational value is entirely in its WORDS: it names the
  // agent and says INSPECT RATHER THAN RE-ISSUE. Before the fix the manager built exactly that
  // string and then dropped it: `onOutcome({kind:"uncertain"})` carried no payload and
  // `settleGoalUncertain` had no parameter to carry one, so the terminal committed core's generic
  // "the success signal did not arrive within the readiness deadline". That reads as a plain
  // failure, which is what teaches an operator to retry, and a retry after a launch that actually
  // SUCCEEDED mints a duplicate agent (#605 records one, driving a shared working tree).
  //
  // WHAT IT WOULD HAVE CAUGHT, AND WHAT IT WOULD NOT. The verdict was always DELIVERED and always
  // on time, measured here, and it is why the assertion below on elapsed time is a real check and
  // not decoration. The defect was never a lost message; it was a lost SENTENCE. A cell that only
  // asserted "a non-ok reply arrives" passes on the broken code, which is precisely why this one
  // asserts the guidance text.
  {
    const restore = (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs;
    const SHORT_MS = 2_000;      // the window under test, shortened so the suite is not 30s long
    const CLIENT_MS = 12_000;    // the caller's own budget, deliberately well ABOVE the window, so
                                 // "returned near the window" cannot be satisfied by a client timeout
    (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = SHORT_MS;
    try {
      const ghostRun = "readiness02";
      writeFileSync(
        join(workspaceRoot, ".cotal", "run", `${ghostRun}.json`),
        JSON.stringify({
          apiVersion: "cotal-launch/v1",
          space: SPACE,
          runId: ghostRun,
          agents: [{ name: "ghost", agent: "ghost-e2e", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "abc123" }],
        }),
      );
      const t0 = Date.now();
      const r = await ep.invokeService("manager", "launch", { runId: ghostRun, name: "ghost" }, { deadlineMs: CLIENT_MS, follow: true });
      const elapsed = Date.now() - t0;
      const msg = r.reply.error?.message ?? "";
      ok("a child that never joins settles the goal `uncertain`", r.reply.ok === false && r.reply.error?.code === "uncertain", r.reply);
      // The delivery half: the verdict rides the terminal at the WINDOW, not at the caller's bound.
      // If this ever fails at ~CLIENT_MS the defect is delivery, which is a different bug from the
      // wording one below; keep them separable.
      ok(`...delivered at the window, not the caller's deadline (${elapsed}ms, window ${SHORT_MS}ms, caller ${CLIENT_MS}ms)`, elapsed < SHORT_MS + 6_000, elapsed);
      // The wording half: THE ASSERTION THE FIX EXISTS FOR. Both halves of the guidance are named
      // explicitly: the diagnosis ("launch status uncertain") and the instruction ("Inspect with"),
      // which is the half that stops the duplicate.
      ok("...carrying the MANAGER's diagnosis, not core's generic line", msg.includes("launch status uncertain"), msg);
      ok("...and the instruction that prevents a duplicate re-issue", msg.includes("Inspect with"), msg);
      ok("...naming the agent it is about", msg.includes("ghost"), msg);
    } finally {
      (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = restore;
    }
  }

  // E. A launch whose agent application waits for the operator is ready once its process runs: it
  // succeeds without presence, well inside the window, and names the screen. One whose process exits
  // at once is still a failure.
  {
    for (const persona of ["picker", "pickexit", "ghostspawn"])
      writeFileSync(join(workspaceRoot, ".cotal", "agents", `${persona}.md`), `---\nname: ${persona}\n---\nNever joins.\n`);
    const t0 = Date.now();
    const reply = await driver.spawn("picker", undefined, { agent: "operator-e2e", events: false, launchOptions: { pick: "" } });
    const elapsed = Date.now() - t0;
    ok("a launch that waits for the operator succeeds once its process runs, naming the screen", reply.ok === true && (reply.data as { waitingFor?: unknown } | undefined)?.waitingFor === "the fixture picker", reply);
    ok(`...without waiting for presence (${elapsed}ms)`, elapsed < 10_000, elapsed);
    const exited = await driver.spawn("pickexit", undefined, { agent: "operator-e2e", events: false, launchOptions: { pick: "", exit: "" } });
    ok("...and one whose process exits at once fails", exited.ok === false && exited.code === "failed", exited);
  }

  // F. A spawn whose process runs but never joins settles `uncertain` with the entity-running
  // detail, which is what lets a caller say it is still starting.
  {
    const restore = (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs;
    (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000;
    try {
      const reply = await driver.spawn("ghostspawn", undefined, { agent: "ghost-e2e", events: false });
      ok("a running spawn that never joins settles `uncertain`", reply.ok === false && reply.code === "uncertain", reply);
      ok("...with the entity-running detail", reply.details?.some((d) => d.kind === GOAL_ENTITY_RUNNING_DETAIL_KIND) === true, reply);
      ok("...and says its process is running", reply.error?.includes("its process is running") === true, reply.error);
      const inspected = await ep.invokeService("manager", "inspect", { name: "ghostspawn" });
      const row = inspected.reply.data as { status?: string; mesh?: string; joinHealth?: { state: string; reason: string } };
      ok("a live never-joining seat exposes degraded join health without claiming process exit",
        inspected.reply.ok === true && row.status === "running" && row.mesh === "absent" &&
        row.joinHealth?.state === "degraded" && row.joinHealth.reason.includes("did not join the mesh within 2000ms"), row);
      const listed = await ep.invokeService("manager", "ps");
      ok("the ps wire surface carries the same degraded join diagnostic", listed.reply.ok === true &&
        (listed.reply.data as Array<{ name: string; joinHealth?: { state: string } }>).some((r) => r.name === "ghostspawn" && r.joinHealth?.state === "degraded"), listed.reply);
      await checkStartingAttach((mgr as unknown as { managerInstanceId: string }).managerInstanceId);
    } finally {
      (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = restore;
    }
  }

  // A slow real child is still joining, not degraded, until its declared window elapses. An
  // uncertain launch remains alive, and its exact-incarnation late join clears the diagnostic.
  {
    writeFileSync(join(workspaceRoot, ".cotal", "agents", "latepending.md"), "---\nname: latepending\n---\nOwned late join.\n");
    const restore = (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs;
    (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000;
    try {
      const spawning = driver.spawn("latepending", undefined, { agent: "slow-e2e", events: false });
      await sleep(700);
      const early = await ep.invokeService("manager", "inspect", { name: "latepending" });
      const earlyRow = early.reply.data as { status?: string; joinHealth?: unknown };
      ok("a seat inside its readiness window stays running without a degraded join claim",
        early.reply.ok === true && earlyRow.status === "running" && earlyRow.joinHealth === undefined, early.reply);
      const reply = await spawning;
      ok("a late join first reaches the bounded uncertain outcome", reply.ok === false && reply.code === "uncertain", reply);
      let late: { status?: string; mesh?: string; presenceIdentityVerified?: boolean; joinHealth?: unknown } = {};
      for (let i = 0; i < 100; i++) {
        const observed = await ep.invokeService("manager", "inspect", { name: "latepending" });
        late = observed.reply.data as typeof late;
        if (late.presenceIdentityVerified && late.mesh !== "offline" && late.mesh !== "absent") break;
        await sleep(100);
      }
      ok("an exact-incarnation late join clears degraded health without stopping the process",
        late.status === "running" && late.presenceIdentityVerified === true && late.mesh !== "offline" && late.mesh !== "absent" && late.joinHealth === undefined, late);
    } finally {
      (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = restore;
    }
  }

  // A two-Manager late join through the shipped agent tool must reuse its accepted goal on retry.
  {
    const secondRoot = mkdtempSync(join(tmpdir(), "cotal-readiness-other-"));
    mkdirSync(join(secondRoot, ".cotal", "agents"), { recursive: true });
    for (const root of [workspaceRoot, secondRoot])
      writeFileSync(join(root, ".cotal", "agents", "toolpending.md"), "---\nname: toolpending\n---\nLate tool join.\n");
    otherManager = new NoClassSpawnManager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot: secondRoot });
    await otherManager.start();
    const mgrInstance = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;
    const otherInstance = (otherManager as unknown as { managerInstanceId: string }).managerInstanceId;
    const config = { space: SPACE, name: "tool-caller", servers: SERVER, kind: "agent" as const, tls: false, subscribe: [], allowSubscribe: [], allowPublish: [] };
    const tool = cotalToolSpecs(config).find(t => t.name === "cotal_spawn")!;
    const caller = new MeshAgent(config);
    caller.start();
    try {
      for (let i = 0; i < 100 && !caller.connected; i++) await sleep(100);
      ok("two-Manager tool caller connected", caller.connected);
      // Both placements use real managers and real process joins. The second explicitly serves
      // on the other Manager, so result identity and retry checks cannot pass on a local default.
      for (const host of [mgr, otherManager]) {
        const instance = (host as unknown as { managerInstanceId: string }).managerInstanceId;
        const original = (host as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs;
        (host as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000;
        try {
          const input = { name: "toolpending", agent: "slow-e2e", instance, events: false };
          const first = await tool.run(caller, config, input);
          const retry = await tool.run(caller, config, input);
          console.log(`tool pending ${instance}: ${JSON.stringify(first)}`);
          ok("late tool spawn reports accepted goal and unknown readiness without a tool error",
            !first.isError && first.structured?.status === "starting" && typeof first.structured.goalId === "string" && first.text.includes("accepted") && first.text.includes("not known yet"), first);
          ok("identical tool retry returns the same accepted goal", retry.structured?.goalId === first.structured?.goalId && !retry.isError, retry);
          const census = await ep.invokeService("manager", "ps", undefined, { instanceId: instance });
          const rows = census.reply.data as Array<{ name: string; lifecycleUid: string }>;
          ok("the selected Manager owns one seat and no numbered duplicate", census.reply.ok && rows.filter(r => r.name.startsWith("toolpending")).length === 1, census.reply);
          ok("the tool names the Manager that accepted the goal", first.structured?.manager === instance, first);
        } finally {
          (host as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = original;
        }
      }
      for (const host of [mgr, otherManager])
        (host as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000;
      // The second Manager takes no class spawn, so every unpinned spawn is won by the first, whichever Manager answered the describe. The
      // class fence cell does not depend on which member the queue picks for a request: its describe is filtered to the second Manager.
      // The unfiltered cell after it keeps one small dependence on that pick: when describe was answered by the second Manager the call is
      // fenced and re-issued, and it fails only if all re-issues were again bound to the second Manager (under an independent pick, one
      // in 2^16 for such an attempt).
      const reply = (r: { reply: unknown }) => r.reply as { ok: boolean; data?: unknown; error?: { code?: string; outcome?: string; details?: Array<{ kind: string } & Record<string, unknown>> } };
      const statusOf = async (instanceId: string) => (reply(await ep!.invokeService("manager", "status", undefined, { instanceId })).data as { classSpawn?: boolean } | undefined)?.classSpawn;
      /** Seats whose name starts with `name` on one Manager, or -1 when the census could not be read, so a failed read never counts as none. */
      const seatsNamed = async (instanceId: string, name: string): Promise<number> => {
        const census = reply(await ep!.invokeService("manager", "ps", undefined, { instanceId }));
        return census.ok && Array.isArray(census.data) ? (census.data as Array<{ name: string }>).filter(row => row.name.startsWith(name)).length : -1;
      };
      const [firstTakes, secondTakes] = [await statusOf(mgrInstance), await statusOf(otherInstance)];
      ok("seam: the first Manager reports that it takes class spawn and the second that it does not", firstTakes === true && secondTakes === false, { firstTakes, secondTakes });
      let secondAnsweredDescribe = false;
      for (let i = 0; i < 40 && !secondAnsweredDescribe; i++)
        secondAnsweredDescribe = (await ep.describeService("manager", { refresh: true })).responder.instanceId === otherInstance;
      ok("seam: the second Manager still answers describe on the class rail", secondAnsweredDescribe);

      // B: a class request is won by a Manager other than the one that answered describe. The describe is filtered to the second Manager
      // through the class-responder selector, and the spawn is sent bound to it on the class rail. Only the first Manager takes it, and
      // its fence refuses before any effect, naming who served it and who the call was bound to. Every re-issue is resolved against the
      // second Manager again, so each is refused the same way, and the refusal is what comes back.
      const fenced = "classfence";
      for (const root of [workspaceRoot, secondRoot])
        writeFileSync(join(root, ".cotal", "agents", `${fenced}.md`), `---\nname: ${fenced}\n---\nClass fence probe.\n`);
      const splitsBefore = ep.splitRecoveryCount;
      const refusedCall = await ep.invokeService("manager", "spawn", { name: fenced, agent: "slow-e2e", events: false }, { classInstanceId: otherInstance, deadlineMs: 30_000 });
      const refusal = reply(refusedCall).error;
      const detail = (refusal?.details ?? []).find(d => d.kind === EP_BIND_REFUSED) as { servedBy?: { instanceId?: string }; boundTo?: { instanceId?: string } } | undefined;
      console.log(`class fence: ${JSON.stringify({ ok: reply(refusedCall).ok, code: refusal?.code, outcome: refusal?.outcome, servedBy: detail?.servedBy?.instanceId, boundTo: detail?.boundTo?.instanceId, answeredBy: refusedCall.responder.instanceId })}`);
      ok("class fence: the spawn bound to the second Manager was refused, not accepted", reply(refusedCall).ok === false, reply(refusedCall));
      ok("class fence: it was the bind fence that refused it: the first Manager served it and the call was bound to the second", detail?.servedBy?.instanceId === mgrInstance && detail?.boundTo?.instanceId === otherInstance, refusal);
      ok("class fence: refused before any effect, as a failed precondition marked not executed, and not as a timeout or a missing responder", refusal?.code === "failed-precondition" && refusal.outcome === "not-executed" && !(refusal.details ?? []).some(d => d.kind === EP_UNANSWERED), refusal);
      ok("class fence: the refusal came from the first Manager", refusedCall.responder.instanceId === mgrInstance, refusedCall.responder);
      ok(`class fence: it was re-issued ${BIND_SPLIT_REISSUES} times and refused each time`, ep.splitRecoveryCount - splitsBefore === BIND_SPLIT_REISSUES, ep.splitRecoveryCount - splitsBefore);
      ok("class fence: no seat was started on either Manager", (await seatsNamed(mgrInstance, fenced)) === 0 && (await seatsNamed(otherInstance, fenced)) === 0);

      // A: the unpinned tool, with describe answered by whichever Manager the queue picks. The spawn lands on the first Manager every
      // time. When describe was answered by the second, the call was bound to it, fenced, and re-issued until the describe and the spawn
      // agreed. The attempts that were such splits are printed; none is required.
      const unpinned = { name: "toolpending", agent: "slow-e2e", events: false };
      const splitAttempts: number[] = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        const described = await caller.ep.describeService("manager", { refresh: true });
        const input = { ...unpinned, name: `classpending${attempt}` };
        for (const root of [workspaceRoot, secondRoot])
          writeFileSync(join(root, ".cotal", "agents", `${input.name}.md`), `---\nname: ${input.name}\n---\nClass queue probe.\n`);
        const anycast = await tool.run(caller, config, input);
        const anycastRetry = await tool.run(caller, config, input);
        if (described.responder.instanceId !== mgrInstance) splitAttempts.push(attempt);
        console.log(`class attempt ${attempt}: describe answered by the ${described.responder.instanceId === mgrInstance ? "first" : "second"} Manager; tool: ${JSON.stringify(anycast)}`);
        ok("an unpinned tool returns its accepting Manager and reuses its claim on retry",
          !anycast.isError && typeof anycast.structured?.manager === "string" && anycastRetry.structured?.goalId === anycast.structured?.goalId, { anycast, anycastRetry });
        ok(`class attempt ${attempt}: the reported Manager is the first, whichever Manager answered describe`, anycast.structured?.manager === mgrInstance, { reported: anycast.structured?.manager, first: mgrInstance, describedBy: described.responder.instanceId });
        ok(`class attempt ${attempt}: the seat is on the first Manager, once, and on no other`, (await seatsNamed(mgrInstance, input.name)) === 1 && (await seatsNamed(otherInstance, input.name)) === 0);
      }
      console.log(`class attempts where describe was answered by the second Manager (a split): ${JSON.stringify(splitAttempts)} of 4`);
    } finally { await caller.stop(); }
    await otherManager.stop({ withAgents: true });
    otherManager = undefined;
  }

  // Tear the spawned keepalives down through the manager (they don't exit on broker loss):
  // inspect resolves the wire target, then the targeted ep despawn (the CLI's stop shape).
  for (const name of ["slowpoke", "unaudited", "slowlaunch", "jcodeslow", "ghost", "picker", "ghostspawn", "pending-attach", "latepending"]) {
    const info = await ep.invokeService("manager", "inspect", { name });
    ok(`inspect resolves ${name}`, info.reply.ok === true, info.reply);
    const row = info.reply.data as { id: string; lifecycleUid: string };
    // A static/open row's `id` is the bare actor under the caller's own owner; a user-mode row's
    // is the composite `owner.actor` — split only when the dot is there (the CLI's exact guard).
    const dot = row.id.indexOf(".");
    const [tOwner, tActor] = dot > 0 ? [row.id.slice(0, dot), row.id.slice(dot + 1)] : [ep.principal.owner, row.id];
    // Operator reach: this one-shot client is NOT the spawner, so owner-mode's spawner-bound
    // privileged semantics refuse it — the instrument rides ANY-mode (the CLI's non-bearer
    // `reach: "any"` shape; on an open mesh the serve side admits it as the old single-trusted-host).
    const stop = await ep.invokeService("manager", "despawn", { graceful: false }, {
      target: { mode: "any", owner: tOwner, actor: tActor, lifecycleUid: row.lifecycleUid },
    });
    ok(`stop ${name} ok`, stop.reply.ok === true, stop.reply);
  }

  console.log(`\nreadiness-window live e2e: ${pass} checks passed`);
} finally {
  await ep?.stop().catch(() => {});
  await driver?.stop().catch(() => {});
  await otherManager?.stop({ withAgents: true }).catch(() => {});
  await mgr?.stop({ withAgents: true }).catch(() => {});
  await Promise.all(kids.map((k) => {
    k.kill("SIGKILL");
    return awaitExit(k);
  }));
  releaseBroker?.();
}
