/**
 * Stock PTY refuses supervise; a childless fixture exercises the restart budget and turn relay.
 *
 * Live: a JWT-auth scratch broker, the real Manager, a real childless stub process that joins presence.
 * SIGKILL is the crash. Identity and lifecycle stay. A pending turn is still pullable after the
 * first restart and yieldable from the replacement process. Spending the budget retires the seat
 * (supervise-crash-loop). A relaunch that never joins presence retires (supervise-recovery-failed).
 * A restart launches on the model the seat runs, which an owner's `set-model` may have switched.
 * A host that cannot honour the policy (user-mode, non-pty) refuses at accept, and so does an
 * in-process start whose budget the spawn schema would refuse.
 *
 * Run: pnpm smoke:manager-supervise-restart   (needs nats-server + node on PATH)
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@nats-io/transport-node";
import {
  createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, standaloneConnectOpts, setupSpaceStreams,
  DEV_OWNER, epCall, invokeCommand, resolveService, readAcceptedRow, readGoalResult, registry,
  type Connector, type EpCaller, type IssuedCaller, type LaunchOpts, type LaunchSpec,
} from "@cotal-ai/core";
import {
  authDir, saveSpaceAuth, agentLifecycleSecretFilePaths, recordMesh, removeMesh, resolveSkillStacks, userAuthStateDir, workspaceSecretStore,
} from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { childlessRuntime } from "./_childless-runtime.js";
import { MANAGER_ENDPOINT, MANAGER_CONTRACTS } from "../src/manager-service-contract.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const STUB = join(here, "e2e-stub.mjs");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown): void => {
  if (v) { ok++; console.log(`  ✓ ${n}`); }
  else { fail++; console.log("  ✗ FAIL:", n, extra === undefined ? "" : extra); }
};
const asValue = (e: unknown) => ({ code: (e as { code?: string }).code, message: String((e as Error).message).slice(0, 240) });

type ManagedRow = {
  name: string;
  id: string;
  lifecycleUid: string;
  handle: { pid?: number };
  launch: { model?: string; variant?: string };
  issued?: { generation: string; acceptedToken: string };
  restart?: { opts: LaunchOpts; recovering: boolean; armed: boolean; policy?: { restarts: number; windowMs: number } };
};

const waitFor = async (predicate: () => boolean, label: string, ms = 20_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) {
      c(`${label} settled in time`, false);
      return false;
    }
    await wait(50);
  }
  c(`${label} settled in time`, true);
  return true;
};

const space = `sup-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-supervise-restart-"));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
// No role: the suite's spawner holds no issued evidence, so it hands on no role (SPEC 13.15).
// The seat names a skill stack, so its restart shows what an in-place relaunch does with one.
writeFileSync(join(workspaceRoot, ".cotal", "agents", "seat.md"), "---\nname: seat\nstacks: [coding]\n---\n");
writeFileSync(join(workspaceRoot, ".cotal", "agents", "user.md"), "---\nname: user\n---\n");
writeFileSync(join(workspaceRoot, ".cotal", "agents", "ext.md"), "---\nname: ext\n---\n");

const spawnedOpts: LaunchOpts[] = [];
const envFor = (o: LaunchOpts): Record<string, string> => ({
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? broker.servers), COTAL_CREDS: String(o.creds),
  COTAL_ID: String(o.id), COTAL_NAME: o.name, PATH: process.env.PATH ?? "",
  ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}),
});
const stubCon: Connector = {
  kind: "connector",
  name: "supervise-stub",
  requires: ["node"],
  buildLaunch: (o): LaunchSpec => {
    spawnedOpts.push(o);
    return { command: "node", args: [STUB], env: envFor(o) };
  },
};
registry.register(stubCon);

const home = mkdtempSync(join(tmpdir(), "cotal-supervise-home-"));
const prevHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;

let manager: Manager | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let runnerNc: Awaited<ReturnType<typeof connect>> | undefined;
let seatNc: Awaited<ReturnType<typeof connect>> | undefined;
let userMgr: Manager | undefined;

try {
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({
    space, servers: broker.servers, auth,
    reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity,
  });

  manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot });
  await manager.start();
  const M = manager as unknown as { agents: Map<string, ManagedRow> };

  const runnerId = newIdentity();
  const runner: EpCaller = { owner: DEV_OWNER, actor: runnerId.id, uid: mintLifecycleUid() };
  runnerNc = await connect({
    servers: broker.servers,
    ...standaloneConnectOpts({ creds: await mintCreds(auth, runnerId, "control-caller-admin", { lifecycleUid: runner.uid }), tls: false }),
    maxReconnectAttempts: 0,
  });
  const call = (command: string, args: Record<string, unknown> | undefined, opts: { id?: string; target?: { actor: string; lifecycleUid: string } } = {}) =>
    epCall(runnerNc!, space, { mode: "one" }, {
      endpoint: MANAGER_ENDPOINT, command, contract: MANAGER_CONTRACTS[command], caller: runner,
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(opts.target ? { target: { mode: "owner" as const, owner: DEV_OWNER, actor: opts.target.actor, lifecycleUid: opts.target.lifecycleUid } } : {}),
    }, { deadlineMs: 20_000, currentEpoch: async () => 0 });
  const actx = (manager as unknown as { goalWriterComponent: { goalWriter: { ctx: Parameters<typeof readGoalResult>[0] }; } }).goalWriterComponent.goalWriter.ctx;
  const resultOf = async (goalId: string, ms: number): Promise<Awaited<ReturnType<typeof readGoalResult>>> => {
    const until = Date.now() + ms;
    for (;;) {
      const fact = await readGoalResult(actx, { endpoint: MANAGER_ENDPOINT, caller: runner, goalId });
      if (fact !== undefined || Date.now() >= until) return fact;
      await wait(200);
    }
  };

  const unknown = await call("spawn", { name: "seat", agent: "supervise-stub", cwd: repoRoot, supervise: { restarts: 1, windowMs: 1000, extra: true } }).then((r) => r.reply, asValue);
  c("opStart refuses an unknown supervise key",
    /unknown key|additional propert/i.test(JSON.stringify(unknown)), unknown);

  const missing = await call("spawn", { name: "seat", agent: "supervise-stub", cwd: repoRoot, supervise: { restarts: 1 } }).then((r) => r.reply, asValue);
  c("opStart refuses a policy without windowMs",
    /windowMs/i.test(JSON.stringify(missing)), missing);

  // The stock PTY owns only the seat process, not detached tool sessions. Its policy must refuse
  // before connector build/provisioning. Recovery mechanics below use an explicitly bounded fixture.
  const refused = await call("spawn", {
    name: "seat", agent: "supervise-stub", cwd: repoRoot, events: false, supervise: { restarts: 1, windowMs: 60_000 },
  }, { id: "uncontained-seat".padEnd(43, "u") }).then((r) => r.reply, asValue);
  c("stock PTY refuses supervise without local-work closure", /cannot prove prior local work ended/.test(JSON.stringify(refused)), refused);
  c("refused supervise creates no seat and builds no connector", M.agents.size === 0 && spawnedOpts.length === 0);
  // e2e-stub.mjs starts no child processes. Only this test's fixed stub can use process exit as
  // closure. This is not a containment implementation or a claim about real connector tools.
  const runtime = (manager as unknown as { runtime: import("@cotal-ai/core").Runtime }).runtime;
  childlessRuntime(runtime, join(workspaceRoot, "childless-runtime"),
    (spec) => spec.command === "node" && spec.args.length === 1 && spec.args[0] === STUB);

  const spawnGoal = "spawn-seat".padEnd(43, "s");
  const spawned = await call("spawn", {
    name: "seat", agent: "supervise-stub", cwd: repoRoot, events: false, supervise: { restarts: 1, windowMs: 60_000 },
  }, { id: spawnGoal }).then((r) => r.reply, asValue);
  const readiness = await resultOf(spawnGoal, 60_000);
  c("the seat started under supervise",
    (spawned as { ok?: boolean }).ok === true && readiness?.state === "succeeded", { spawned, readiness });

  const row = M.agents.get("seat");
  const firstPid = row?.handle.pid;
  const firstId = row?.id;
  const firstUid = row?.lifecycleUid;
  c("the live seat has a process pid", typeof firstPid === "number" && firstPid > 0, firstPid);

  const seatCreds = firstUid
    ? readFileSync(agentLifecycleSecretFilePaths(workspaceRoot, space, "seat", firstUid).creds, "utf8")
    : "";
  const turnOf = (goalId: string, deadlineMs: number) => call("turn",
    { payload: JSON.stringify({ run: "r1", step: "turn:seat", context: "do the thing" }), deadlineMs },
    { id: goalId, target: { actor: row!.id, lifecycleUid: row!.lifecycleUid } });

  const g1 = "g1".padEnd(43, "a");
  const a1 = row ? await turnOf(g1, 600_000).then((r) => r.reply, asValue) : { ok: false, error: "no seat" };
  c("a turn is accepted against the live seat", (a1 as { ok?: boolean }).ok === true, a1);

  const pendingOf = (mgr: Manager): { seatDiedAt?: number } | undefined =>
    (mgr as unknown as { turnRelay: { pendingTurns: Map<string, { seatDiedAt?: number }> } }).turnRelay.pendingTurns.get(`${runner.owner}.${runner.actor}.${runner.uid}.${g1}`);

  // What the manager keeps once the seat's own presence marks an owner's `set-model` switch.
  if (row) Object.assign(row.launch, { model: "switched-model", variant: "high" });
  // A recorded bundle root that no longer exists: the restart must resolve the name again, not reuse it.
  const shippedStacks = resolveSkillStacks("supervise-stub", ["coding"]);
  const recordedStacks = row?.restart?.opts.stacks;
  if (row?.restart && recordedStacks)
    row.restart.opts = { ...row.restart.opts, stacks: recordedStacks.map((stack) => ({ ...stack, root: join(workspaceRoot, "no-such-bundle") })) };
  if (typeof firstPid === "number") {
    try { process.kill(firstPid, "SIGKILL"); } catch (e) { c("SIGKILL the live pid", false, e); }
  }

  const recovered = await waitFor(() => {
    const cur = M.agents.get("seat");
    return !!cur && cur.handle.pid !== undefined && cur.handle.pid !== firstPid && cur.restart?.recovering === false;
  }, "first recovery");
  const after = M.agents.get("seat");
  c("a supervised crash keeps the same managed row", recovered && after !== undefined && M.agents.has("seat"));
  c("a supervised crash keeps identity and lifecycle", after?.id === firstId && after?.lifecycleUid === firstUid, { id: after?.id, uid: after?.lifecycleUid, firstId, firstUid });
  c("the replacement process has a different pid", typeof after?.handle.pid === "number" && after.handle.pid !== firstPid, { firstPid, next: after?.handle.pid });
  c("a restart launches on the model and variant the seat was switched to, not its launch model",
    spawnedOpts[1]?.model === "switched-model" && spawnedOpts[1]?.variant === "high", { model: spawnedOpts[1]?.model, variant: spawnedOpts[1]?.variant });
  c("the first launch carries the persona's resolved skill stack",
    JSON.stringify(spawnedOpts[0]?.stacks) === JSON.stringify(shippedStacks) && JSON.stringify(recordedStacks) === JSON.stringify(shippedStacks),
    { launched: spawnedOpts[0]?.stacks, recorded: recordedStacks });
  c("a restart resolves the recorded stack name again and does not reuse the recorded root",
    JSON.stringify(spawnedOpts[1]?.stacks) === JSON.stringify(shippedStacks), spawnedOpts[1]?.stacks);
  c("a restart never replays fork source or initial prompt",
    spawnedOpts.length >= 2 && spawnedOpts[1]?.resume === undefined && spawnedOpts[1]?.prompt === undefined, spawnedOpts[1]);
  c("a pending turn is not stamped dead across a restart", pendingOf(manager) !== undefined && pendingOf(manager)?.seatDiedAt === undefined, pendingOf(manager));

  if (row && after) {
    seatNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: seatCreds, tls: false }), maxReconnectAttempts: 0 });
    // The seat's credential is an issuance (SPEC 13.15): its rows live on the versioned rail, so
    // its caller carries the generation it discovers from the accepted row under its own grant.
    const seatRef = await readAcceptedRow(seatNc, space, after.issued!.acceptedToken);
    const seatTriple: EpCaller = { owner: DEV_OWNER, actor: after.id, uid: after.lifecycleUid, generation: seatRef.generation } as IssuedCaller;
    const seatService = await resolveService(seatNc, space, MANAGER_ENDPOINT, seatTriple);
    const pulled = await invokeCommand(seatNc, space, seatService, "turn-pending", undefined, { target: { mode: "self" }, deadlineMs: 10_000 }).then((r) => r.reply, asValue);
    const turns = ((pulled as { data?: { turns?: Array<{ goalId?: string }> } }).data?.turns ?? []);
    c("the replacement process can still pull the pending turn",
      (pulled as { ok?: boolean }).ok === true && turns.length === 1 && turns[0]?.goalId === g1, pulled);
    const y = await invokeCommand(seatNc, space, seatService, "turn-yield", { goalId: g1, status: "done", note: "after restart" }, { target: { mode: "self" }, deadlineMs: 10_000 }).then((r) => r.reply, asValue);
    c("the replacement process yields the same turn",
      (y as { ok?: boolean }).ok === true && (y as { data?: { state?: string } }).data?.state === "succeeded", y);
    await seatNc.drain().catch(() => seatNc?.close());
    seatNc = undefined;
  } else {
    c("the replacement process can still pull the pending turn", false, "no seat triple");
    c("the replacement process yields the same turn", false, "no seat triple");
  }

  const secondPid = M.agents.get("seat")?.handle.pid;
  const launchesBeforeSpend = spawnedOpts.length;
  if (typeof secondPid === "number") {
    try { process.kill(secondPid, "SIGKILL"); } catch (e) { c("SIGKILL the replacement pid", false, e); }
  }
  await waitFor(() => !M.agents.has("seat"), "spent budget");
  c("spending the restart budget starts no further replacement", spawnedOpts.length === launchesBeforeSpend, spawnedOpts.length);
  c("a spent supervise budget retires the seat", !M.agents.has("seat"));

  writeFileSync(join(workspaceRoot, ".cotal", "agents", "fail.md"), "---\nname: fail\n---\n");
  const failGoal = "spawn-fail".padEnd(43, "f");
  const failSpawned = await call("spawn", {
    name: "fail", agent: "supervise-stub", cwd: repoRoot, events: false, supervise: { restarts: 2, windowMs: 60_000 },
  }, { id: failGoal }).then((r) => r.reply, asValue);
  const failReady = await resultOf(failGoal, 60_000);
  const failRow = M.agents.get("fail");
  c("a second supervised seat started so a failed relaunch can be observed",
    (failSpawned as { ok?: boolean }).ok === true && failReady?.state === "succeeded" && failRow !== undefined, { failSpawned, failReady });
  const failPid = failRow?.handle.pid;
  // The next recoverManagedSession calls the same connector.buildLaunch. Point it at a
  // command that is not on PATH so the live PtyRuntime.spawn throws; that is the
  // supervise-recovery-failed catch, without wrapping Manager.runtime.
  const previousBuild = stubCon.buildLaunch;
  const origErr = console.error;
  const logs: string[] = [];
  try {
    stubCon.buildLaunch = (o) => ({ command: "cotal-supervise-missing-binary", args: [], env: envFor(o) });
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
      origErr.apply(console, args);
    };
    if (typeof failPid === "number") {
      try { process.kill(failPid, "SIGKILL"); } catch (e) { c("SIGKILL the fail pid", false, e); }
    }
    await waitFor(() => !M.agents.has("fail"), "failed relaunch", 15_000);
  } finally {
    console.error = origErr;
    stubCon.buildLaunch = previousBuild;
  }
  c("a failed supervised relaunch retires the seat",
    !M.agents.has("fail") && logs.some((l) => l.includes("this manager retired it after a supervised restart failed")),
    logs.filter((l) => /fail|reap|restart/i.test(l)).slice(-6));

  writeFileSync(join(workspaceRoot, ".cotal", "agents", "restricted.md"), "---\nname: restricted\n---\n");
  const restricted = await manager.startAgent({ name: "restricted", agent: "supervise-stub", cwd: repoRoot, events: false, supervise: { restarts: 2, windowMs: 60_000 } });
  const restrictedPid = M.agents.get("restricted")?.handle.pid;
  c("a supervised seat joins before its host preflight changes", restricted.ok && typeof restrictedPid === "number", restricted);
  const refusal = "test connector cannot restart on this host";
  let observedCwd: string | undefined;
  const launches = spawnedOpts.length;
  const restrictedLogs: string[] = [];
  try {
    stubCon.launchUnavailable = ({ cwd } = {}) => { observedCwd = cwd; return refusal; };
    console.error = (...args: unknown[]) => { restrictedLogs.push(args.join(" ")); origErr(...args); };
    if (typeof restrictedPid === "number") process.kill(restrictedPid, "SIGKILL");
    await waitFor(() => !M.agents.has("restricted"), "host refused restart", 15_000);
    c("crash recovery passes a managed cwd, preserves the refusal, and skips buildLaunch",
      !!observedCwd && spawnedOpts.length === launches && restrictedLogs.some((line) => line.includes(refusal)), restrictedLogs);
  } finally {
    delete stubCon.launchUnavailable;
    console.error = origErr;
  }

  // The budget is the manager's to enforce, not only the wire's: the exported `startAgent` refuses
  // what the spawn schema refuses, before anything launches (#3298).
  const badPolicies: [string, { restarts: number; windowMs: number }, string][] = [
    ["zero restarts", { restarts: 0, windowMs: 60_000 }, "supervise.restarts"],
    ["negative restarts", { restarts: -1, windowMs: 60_000 }, "supervise.restarts"],
    ["fractional restarts", { restarts: 1.5, windowMs: 60_000 }, "supervise.restarts"],
    ["NaN restarts", { restarts: Number.NaN, windowMs: 60_000 }, "supervise.restarts"],
    ["infinite restarts", { restarts: Number.POSITIVE_INFINITY, windowMs: 60_000 }, "supervise.restarts"],
    ["a zero window", { restarts: 1, windowMs: 0 }, "supervise.windowMs"],
    ["a negative window", { restarts: 1, windowMs: -1_000 }, "supervise.windowMs"],
  ];
  for (const [i, [label, policy, field]] of badPolicies.entries()) {
    const name = `bad${i}`;
    writeFileSync(join(workspaceRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n---\n`);
    const launches = spawnedOpts.length;
    const r = await manager.startAgent({ name, agent: "supervise-stub", cwd: repoRoot, events: false, supervise: policy });
    c(`in-process startAgent refuses ${label} before launching`,
      r.ok === false && (r.error ?? "").startsWith(`${field}: expected a positive integer`) && spawnedOpts.length === launches && !M.agents.has(name),
      { r, launched: spawnedOpts.length - launches });
  }

  const userRoot = mkdtempSync(join(tmpdir(), "cotal-supervise-user-"));
  mkdirSync(join(userRoot, ".cotal", "agents"), { recursive: true });
  saveSpaceAuth(authDir(userRoot), auth);
  writeFileSync(join(userRoot, ".cotal", "agents", "user.md"), "---\nname: user\nrole: worker\n---\n");
  mkdirSync(userAuthStateDir(userRoot, space), { recursive: true });
  writeFileSync(join(userAuthStateDir(userRoot, space), "idp.json"), "{}\n");
  recordMesh({ space, server: broker.servers, root: userRoot, mode: "user", ts: new Date().toISOString() });
  // A second workspace root is required (the lease refuses a second manager on the
  // same root). The daemon already bound at `workspaceRoot` would then fail the
  // store-identity challenge. Unbind it first so start sees an absent rail, which
  // is not a named store, and the cell can still grade the user-mode accept
  // refusal. Later cells do not need the daemon.
  await waitFor(() => (manager as unknown as {
    retirement: {
      retiring: Map<string, unknown>;
    };
  }).retirement.retiring.size === 0,
    "fixture retirements completed before delivery teardown");
  await delivery?.stop().catch(() => {});
  delivery = undefined;
  userMgr = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: userRoot });
  await userMgr.start();
  const user = await userMgr.startAgent({ name: "user", agent: "supervise-stub", cwd: repoRoot, supervise: { restarts: 1, windowMs: 1_000 } });
  c("user-mode refuses supervise at accept",
    user.ok === false && (user.error ?? "").includes("a user-mode seat has no static slot"), user);
  await userMgr.stop({ withAgents: true }).catch(() => {});
  userMgr = undefined;
  removeMesh(space);

  // The accept check is `this.runtime.kind !== "pty"` before any spawn. Flip the live manager's
  // kind in place rather than starting a second instance on the same workspace (the lease refuses
  // that). Restore pty before teardown.
  const liveRuntime = (manager as unknown as { runtime: { kind: string } }).runtime;
  const previousKind = liveRuntime.kind;
  liveRuntime.kind = "tmux";
  const ext = await manager.startAgent({ name: "ext", agent: "supervise-stub", cwd: repoRoot, supervise: { restarts: 1, windowMs: 1_000 } });
  c("a non-pty runtime refuses supervise at accept", ext.ok === false && (ext.error ?? "").includes("runtime \"tmux\""), ext);
  liveRuntime.kind = previousKind;
} finally {
  await seatNc?.drain().catch(() => seatNc?.close());
  await runnerNc?.drain().catch(() => runnerNc?.close());
  await userMgr?.stop({ withAgents: true }).catch(() => {});
  await manager?.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop().catch(() => {});
  await broker.stop().catch(() => {});
  if (prevHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = prevHome;
}

const EXPECTED = 37;
const ran = ok + fail;
console.log(`supervise restart smoke: ${ok} passed, ${fail} failed`);
if (ran !== EXPECTED) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED} cells; a partial run is not a pass`);
  process.exit(1);
}
process.exit(fail === 0 ? 0 : 1);
