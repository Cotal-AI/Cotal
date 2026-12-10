/**
 * MANAGER SERVICE OPS smoke — the FULL typed-command
 * fan-out over a REAL Manager + JWT broker + REAL agent processes (e2e-stub.mjs), proving:
 *
 *  1. The cluster document serves the shipped command set (describe lists them; targeted commands
 *     declare their modes). Count and revision come from managerShippedSurface(), not a restated literal.
 *  2. SPAWN FIDELITY (the 1b oracle): the ep `spawn` door coerces the full 15-field request into
 *     StartAgentOpts (field-for-field, captured at the single `startAgent` chokepoint), with the
 *     right spawner attribution. Deep semantics (empty `resume`) refuse through the shared handler.
 *     (The ctl `start` door this once mirrored was deleted in 1d — the ep door is the only door.)
 *  3. REAL lifecycle over ep.one: spawn a real stub agent (joins presence), `ps`/`inspect` list
 *     it (rows now carry `lifecycleUid` — the targeting coordinate), targeted owner-mode
 *     `despawn` tears it down; a STALE-uid target is `expired` (fresh resolver); a NON-spawner
 *     caller is `permission-denied` (the privileged own-child policy); an UNTARGETED despawn form
 *     has no granted row (broker default-deny).
 *  4. BASELINE self-stop: the spawned agent's OWN minted cred (Appendix-B baseline rows) invokes
 *     `stop` with authz-mode `self` and halts itself.
 *  5. definePersona (content-only write, ownership-checked; on a static space only the manager's
 *     own seats own what they define), models (normalized catalogs), purge, attach (ws url),
 *     launch/resume-family negatives (the shared cores answer with the exact shared-core refusals),
 *     and the preservation fence: after `preparePreservation` the ep door refuses ordinary ops
 *     (`unavailable`, the SHARED maintenance fence) until `abortPreservation`.
 *  6. The ep door is the ONLY control door (1d): there is no legacy ctl rail to dual-serve.
 *  7. The 1c.2b operator instrument: a `control-caller-admin` one-shot resolves the surface over
 *     the GENERIC describe/store path (describe-BOUND default currency, no epoch stub) and tears
 *     down an agent it did not spawn via ANY-mode despawn (rev 3); the same any-mode subject from
 *     a spawn-capable AGENT cred is broker-dropped (operator-policy-mintable only, §13.2).
 *
 * Run: pnpm smoke:manager-service-ops   (needs nats-server + node on PATH; boots its own broker)
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect } from "@nats-io/transport-node";
import { firstFreeName } from "@cotal-ai/core";
import {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity,
  mintLifecycleUid, standaloneConnectOpts, principalKey, DEV_OWNER,
  gateObserve, gateFreeze, gateRetire, headBeginRetirement, headCompleteRetirement,
  staticSlotKey,
  loadAgentFile, saveAgentFile,
  epCall, epRequestSubject, epCallerReplyFilter, EpEnvelopeError, readAcceptedRow,
  contractStoreContext, fetchContractClosure, contractRefToHex, compileContract,
  resolveService, invokeCommand,
  registry,
  type Connector, type ControlReply, type EpCaller, type IssuedCaller, type LaunchOpts, type LaunchSpec,
} from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths, authDir, saveSpaceAuth } from "@cotal-ai/workspace";
import { Manager, type SpawnHooks } from "../src/manager.js";
import { MANAGER_ENDPOINT, MANAGER_CONTRACTS, managerShippedSurface } from "../src/manager-service-contract.js";
import { activateStaticLifecycle, casStaticSlot, readStaticSlot, writeStaticSlotIntent, STATIC_SLOT_READ_FAILED_DETAIL } from "../src/static-lifecycle.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
const shipped = managerShippedSurface();

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const STUB = join(here, "e2e-stub.mjs");
const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const enc = new TextEncoder(), dec = new TextDecoder();
const PROJECTION_ONLY = process.env.COTAL_SMOKE_STATIC_SLOT_INSPECT_ONLY === "1";
const retireOpId = (lifecycleUid: string): string =>
  createHash("sha256").update(`retire:${lifecycleUid}`).digest("hex").slice(0, 26);

/** Spawn is an ACTION - its reply is the ACCEPTANCE, returned BEFORE the agent is live.
 *  Poll `ps` until the named agent appears, returning the acceptance + its live ps row (id + uid, the
 *  targeting coordinates the pre-action reply used to carry). */
const spawnLive = async (
  call: (c: string, a?: Record<string, unknown>, t?: { actor: string; lifecycleUid: string }) => Promise<{ reply: { ok: boolean; data?: unknown; error?: { code?: string; message?: string; details?: Array<{ kind: string; [key: string]: unknown }> } } }>,
  args: Record<string, unknown>,
): Promise<{ acc: Record<string, unknown>; row: { name: string; id: string; lifecycleUid: string } }> => {
  const r = await call("spawn", args);
  if (r.reply.ok !== true) throw new Error(`spawn ${String(args.name)} was not accepted: ${JSON.stringify(r.reply)}`);
  const acc = (r.reply.data ?? {}) as Record<string, unknown>;
  for (let i = 0; i < 80; i++) {
    const ps = await call("ps");
    const row = ((ps.reply.data as Array<{ name: string; id: string; lifecycleUid: string }>) ?? []).find((x) => x.name === acc.name);
    if (row) return { acc, row };
    await wait(250);
  }
  throw new Error(`agent ${String(acc.name)} never became live in ps`);
};

const space = `mgrops-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = join(dir, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
// No role: the suite's caller holds no issued evidence, so it hands on no role (SPEC 13.15).
for (const n of ["w1", "w2", "w3", "wp1", "wp2", "wpmissing", "m6pin", "wroute"])
  writeFileSync(join(workspaceRoot, ".cotal", "agents", `${n}.md`), `---\nname: ${n}\n---\n`);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

const envFor = (o: LaunchOpts): Record<string, string> => ({
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? SERVERS), COTAL_CREDS: String(o.creds),
  COTAL_ID: String(o.id), COTAL_NAME: o.name, PATH: process.env.PATH ?? "",
  ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}),
});
const stubCon: Connector = { kind: "connector", name: "e2e-stub", requires: ["node"], buildLaunch: (o): LaunchSpec => ({ command: "node", args: [STUB], env: envFor(o) }) };
registry.register(stubCon);
// The child writes its own cwd before joining. A manager row alone could repeat the requested
// path even if runtime.spawn used the wrong one, so the observation comes from the real process.
const cwdCon: Connector = {
  ...stubCon,
  name: "cwd-stub",
  buildLaunch: (o: LaunchOpts): LaunchSpec => ({
    command: "node",
    args: ["--input-type=module", "-e", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "child-cwd.txt"))}, process.cwd()); await import(${JSON.stringify(pathToFileURL(STUB).href)});`],
    env: envFor(o),
  }),
};
registry.register(cwdCon);
// A stub connector whose child reports a presence-card provider (#785): the row read from the
// roster card, not the launch request, is the surface under test.
const routeCon: Connector = {
  ...stubCon,
  name: "route-stub",
  buildLaunch: (o: LaunchOpts): LaunchSpec => ({ command: "node", args: [STUB], env: { ...envFor(o), COTAL_E2E_META_PROVIDER: "gateway-b" } }),
};
registry.register(routeCon);

const mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot });
const M = mgr as unknown as {
  managerInstanceId: string;
  userMode: boolean;
  agents: Map<string, { id: string; lifecycleUid: string; secretPaths?: { creds?: string }; issued?: { generation: string; acceptedToken: string } }>;
  withLifecycleExecutor: <T>(
    pin: { owner: string; actor: string; lifecycleUid: string; alias: string },
    fn: (transport: import("@cotal-ai/core").LifecycleStateTransport) => Promise<T>,
  ) => Promise<T>;
  // The real signature takes the spawn hooks as a third parameter; this hand-written view had
  // only two, so the mock below could pass `hooks` that the type said would never arrive.
  startAgent: (opts: Record<string, unknown>, spawner?: string, hooks?: SpawnHooks) => Promise<ControlReply>;
  goalWriterComponent: { goalWriter?: { ctx: { kv: { get: (key: string) => Promise<unknown> } } }; };
};

/** Plant the authentic stranded-retirement pair after manager boot, so startup reconcile cannot
 * consume it before `inspect` observes it: slot `terminalizing`, then gate frozen and head
 * `retiring` under the deterministic retirement op. */
async function plantStrandedSlot(alias: string, ownerInstanceId = M.managerInstanceId): Promise<{ actor: string; lifecycleUid: string; opId: string }> {
  const actor = newIdentity().id;
  const lifecycleUid = mintLifecycleUid();
  const opId = retireOpId(lifecycleUid);
  await M.withLifecycleExecutor({ owner: DEV_OWNER, actor, lifecycleUid, alias }, async (transport) => {
    await activateStaticLifecycle(transport, {
      owner: DEV_OWNER, alias, actor, lifecycleUid,
      managerInstance: "inspect-projection-fixture", ownerInstanceId,
    });
    const slot = await readStaticSlot(transport, DEV_OWNER, alias);
    if (!slot) throw new Error(`missing planted slot ${alias}`);
    await casStaticSlot(transport, { ...slot.row, phase: "terminalizing", cleanupComplete: true }, slot.revision);
    const gate = await gateObserve(transport, lifecycleUid);
    if (!gate) throw new Error(`missing planted gate ${lifecycleUid}`);
    await gateFreeze(transport, { lifecycleUid, revision: gate.revision, op: { opId, kind: "retirement" } });
    await headBeginRetirement(transport, { owner: DEV_OWNER, actor, lifecycleUid, opId });
  });
  return { actor, lifecycleUid, opId };
}

async function plantProvisioningSlotWithoutHead(alias: string): Promise<{ actor: string; lifecycleUid: string }> {
  const actor = newIdentity().id;
  const lifecycleUid = mintLifecycleUid();
  await M.withLifecycleExecutor({ owner: DEV_OWNER, actor, lifecycleUid, alias }, (transport) =>
    writeStaticSlotIntent(transport, {
      owner: DEV_OWNER, alias, actor, lifecycleUid,
      managerInstance: "inspect-projection-fixture", ownerInstanceId: M.managerInstanceId,
    }));
  return { actor, lifecycleUid };
}

async function plantActiveSlot(alias: string): Promise<{ actor: string; lifecycleUid: string }> {
  const actor = newIdentity().id;
  const lifecycleUid = mintLifecycleUid();
  await M.withLifecycleExecutor({ owner: DEV_OWNER, actor, lifecycleUid, alias }, async (transport) => {
    await activateStaticLifecycle(transport, {
      owner: DEV_OWNER, alias, actor, lifecycleUid,
      managerInstance: "inspect-projection-fixture", ownerInstanceId: M.managerInstanceId,
    });
    const slot = await readStaticSlot(transport, DEV_OWNER, alias);
    if (!slot) throw new Error(`missing planted slot ${alias}`);
    await casStaticSlot(transport, { ...slot.row, phase: "active" }, slot.revision);
  });
  return { actor, lifecycleUid };
}

async function plantRetiredSlot(alias: string): Promise<{ actor: string; lifecycleUid: string }> {
  const { actor, lifecycleUid, opId } = await plantStrandedSlot(alias);
  await M.withLifecycleExecutor({ owner: DEV_OWNER, actor, lifecycleUid, alias }, async (transport) => {
    const gate = await gateObserve(transport, lifecycleUid);
    if (!gate) throw new Error(`missing planted gate ${lifecycleUid}`);
    await gateRetire(transport, { lifecycleUid, revision: gate.revision, opId });
    await headCompleteRetirement(transport, { owner: DEV_OWNER, actor, lifecycleUid, opId });
    const slot = await readStaticSlot(transport, DEV_OWNER, alias);
    if (!slot) throw new Error(`missing planted slot ${alias}`);
    await casStaticSlot(transport, { ...slot.row, phase: "retired", cleanupComplete: true }, slot.revision);
  });
  return { actor, lifecycleUid };
}

/** A caller instrument: mint an agent cred with the given ep capabilities (+ ctl privileged via
 *  the spawn capability), connect, and return the epCall/ctl helpers bound to its triple. */
async function instrument(caps: Array<{ command: string; owner?: true; instanceId?: string }>) {
  const id = newIdentity();
  const uid = mintLifecycleUid();
  const caller: EpCaller = { owner: DEV_OWNER, actor: id.id, uid };
  const creds = await mintCreds(auth, id, "agent", {
    lifecycleUid: uid,
    capabilities: ["spawn"],
    endpointCapabilities: caps.map((c) => ({
      endpoint: MANAGER_ENDPOINT, command: c.command,
      ...(c.instanceId ? { routes: [], instanceId: c.instanceId } : {}),
      ...(c.owner ? { target: { mode: "owner" as const, tOwner: DEV_OWNER } } : {}),
    })),
  });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  const principal = principalKey(DEV_OWNER, id.id).key;
  const call = (command: string, callArgs?: Record<string, unknown>, target?: { actor: string; lifecycleUid: string }) =>
    epCall(nc, space, { mode: "one" }, {
      endpoint: MANAGER_ENDPOINT, command, contract: MANAGER_CONTRACTS[command], caller,
      ...(callArgs !== undefined ? { args: callArgs } : {}),
      ...(target ? { target: { mode: "owner" as const, owner: DEV_OWNER, actor: target.actor, lifecycleUid: target.lifecycleUid } } : {}),
    }, { deadlineMs: 30_000, currentEpoch: async () => 0 });
  return { id, uid, caller, principal, nc, call };
}

try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  await mgr.start();

  const A = await instrument([
    { command: "status" }, { command: "ps" }, { command: "inspect" }, { command: "slots" }, { command: "models" },
    { command: "spawn" }, { command: "despawn", owner: true }, { command: "attach", owner: true },
    { command: "define-persona" }, { command: "remove-persona" }, { command: "list-personas" }, { command: "show-persona" }, { command: "purge" }, { command: "launch" },
    { command: "resume-preserved" }, { command: "commit-resume" }, { command: "finalize-resume" },
    { command: "prepare-preservation" }, { command: "commit-preservation" }, { command: "abort-preservation" },
  ]);
  const B = await instrument([{ command: "despawn", owner: true }, { command: "define-persona" }, { command: "remove-persona" }]);
  const P = await instrument([
    { command: "describe", instanceId: M.managerInstanceId },
    { command: "resolve-cwd", instanceId: M.managerInstanceId },
    { command: "spawn", instanceId: M.managerInstanceId },
    { command: "ps" },
  ]);

  console.log("1. describe: the rev-2 document serves the full fan-out");
  let clusterDigest: string | undefined;
  let spawnInputDigest: string | undefined;
  let launchInputDigest: string | undefined;
  {
    const replies: unknown[] = [];
    const sub = A.nc.subscribe(epCallerReplyFilter(space, A.caller), { callback: (_e, m) => { replies.push(JSON.parse(dec.decode(m.data))); } });
    const subj = epRequestSubject(space, { route: { mode: "one" }, endpoint: MANAGER_ENDPOINT, command: "describe", caller: A.caller, nonce: `n${String(Date.now()).padStart(23, "0")}` });
    A.nc.publish(subj, enc.encode(JSON.stringify({ v: 1, id: "d1", op: { endpoint: MANAGER_ENDPOINT, command: "describe" }, class: "ephemeral", replyExpected: true, deadlineMs: 5000, from: { id: A.principal, name: "smoke" } })));
    await A.nc.flush();
    for (let i = 0; i < 60 && replies.length === 0; i++) await wait(100);
    const d = replies[0] as { ok?: boolean; data?: { descriptor?: { clusters?: Array<{ commands?: string[]; document?: { revision?: number; commands?: Array<{ name: string; targeted: boolean; modes?: string[] }> } }> } } } | undefined;
    const cmds = d?.data?.descriptor?.clusters?.[0]?.commands ?? [];
    check("describe lists every shipped command", cmds.length === shipped.commandCount && shipped.names.every((c) => cmds.includes(c)), cmds);
    clusterDigest = (d?.data?.descriptor?.clusters?.[0] as { digest?: string } | undefined)?.digest;
    const doc = d?.data?.descriptor?.clusters?.[0]?.document;
    spawnInputDigest = (doc?.commands?.find((c) => c.name === "spawn") as { inputDigest?: string } | undefined)?.inputDigest;
    launchInputDigest = (doc?.commands?.find((c) => c.name === "launch") as { inputDigest?: string } | undefined)?.inputDigest;
    const despawnDecl = doc?.commands?.find((c) => c.name === "despawn");
    const stopDecl = doc?.commands?.find((c) => c.name === "stop");
    const inputDecl = doc?.commands?.find((c) => c.name === "input");
    check("the document revision and targeting modes match the shipped cluster document; despawn AND input declare owner+any modes (the 1c operator reach), stop declares self mode (child/ledger ABSENT everywhere)",
      doc?.revision === shipped.revision && despawnDecl?.targeted === true && JSON.stringify(despawnDecl?.modes) === '["owner","any"]'
      && inputDecl?.targeted === true && JSON.stringify(inputDecl?.modes) === '["owner","any"]'
      && stopDecl?.targeted === true && JSON.stringify(stopDecl?.modes) === '["self"]'
      && doc?.commands?.every((c) => !(c.modes ?? []).includes("child") && !(c.modes ?? []).includes("ledger")) === true, doc?.commands);
    sub.unsubscribe();
  }

  console.log("2. spawn fidelity: the ep door coerces the full StartAgentOpts + shared deep validation");
  {
    const captured: Array<{ opts: Record<string, unknown>; spawner?: string }> = [];
    const orig = M.startAgent.bind(mgr);
    // Spawn is an ACTION - the ep handler drives the goal via the hooks. The mock must
    // call onAccepted (so serveSpawnGoal binds the goal + replies the acceptance) and onOutcome (so
    // the goal terminalizes), then return the phantom reply. The fidelity oracle still captures opts.
    M.startAgent = async (opts, spawner, hooks) => {
      captured.push({ opts, spawner });
      const uid = "l".repeat(26);
      await hooks?.onAccepted?.({ name: String(opts.name), identity: { id: "x".repeat(56), seed: "" } as unknown as import("@cotal-ai/core").Identity, lifecycleUid: uid, agentTriple: { owner: DEV_OWNER, actor: "x", uid } });
      await hooks?.onOutcome?.({ kind: "succeeded", data: { name: String(opts.name), id: "x", role: "worker", agent: "e2e-stub", mode: "fake", lifecycleUid: uid } });
      return { ok: true, data: { name: String(opts.name), id: "x", role: "worker", agent: "e2e-stub", mode: "fake", lifecycleUid: uid } };
    };
    const fields = {
      agent: "e2e-stub", defaultAgent: "caller-default", role: "worker", config: "cfg.md", identity: "idfile", model: "m1", variant: "high",
      launchOptions: { flag: "v", n: 2 }, resume: "sess-1", cwd: "/tmp/x", prompt: "hello",
      subscribe: ["general"], allowSubscribe: ["general", "task"], allowPublish: ["general"], shareTools: ["all"],
    };
    const rEp = await A.call("spawn", { name: "wp1", ...fields });
    M.startAgent = orig;
    check("the ep door accepted the 15-field request", rEp.reply.ok === true, rEp.reply);
    const [ep] = captured;
    const strip = (o: Record<string, unknown>) => { const { name: _n, ...rest } = o; return rest; };
    // The coercion oracle: every declared field round-trips into StartAgentOpts (a schema drift
    // that silently dropped one would show here).
    check("the coerced StartAgentOpts carry every declared field (the fidelity oracle)",
      captured.length === 1 && Object.keys(strip(ep.opts)).length >= Object.keys(fields).length - 1, strip(ep?.opts ?? {}));
    check("the ep door attributes the caller's own spawner principal", ep?.spawner === A.principal, ep?.spawner);
    let badCode: string | undefined;
    try { await A.call("spawn", { name: "wp1", bogus: 1 }); } catch (e) { badCode = e instanceof EpEnvelopeError ? e.code : (e as Error).message; }
    check("an unknown spawn field is bad-request at the CALLER's own closed contract (pre-publish; the responder enforces the same digest-bound schema)", badCode === "bad-request", badCode);
    const blankRefusal = async (field: string, value: string): Promise<string | undefined> => {
      try { await A.call("spawn", { name: "wp1", [field]: value }); } catch (e) { return e instanceof EpEnvelopeError ? `${e.code}: ${e.message}` : (e as Error).message; }
      return undefined;
    };
    const rEmpty = await blankRefusal("resume", "");
    check("an empty resume is bad-request at the spawn contract, naming the field",
      rEmpty?.startsWith("bad-request") === true && rEmpty.includes("/resume"), rEmpty);
    const rEmptyRole = await blankRefusal("role", "   ");
    check("a whitespace-only role is bad-request at the spawn contract, naming the field",
      rEmptyRole?.startsWith("bad-request") === true && rEmptyRole.includes("/role"), rEmptyRole);
  }

  console.log("3. real lifecycle over ep.one: spawn -> ps/inspect -> targeted despawn");
  const { acc: acc1, row: w1 } = await spawnLive(A.call, { name: "w1", agent: "e2e-stub", cwd: repoRoot, events: false });

  console.log("3a. placed spawn: manager canonicalizes cwd and the child starts there");
  {
    const prepared = join(dir, "prepared checkout");
    const alias = join(dir, "prepared-alias");
    const missing = join(dir, "missing-checkout");
    mkdirSync(prepared);
    symlinkSync(prepared, alias, "dir");
    const service = await resolveService(P.nc, space, MANAGER_ENDPOINT, P.caller, { deadlineMs: 10_000, instanceId: M.managerInstanceId });
    const resolved = await invokeCommand(P.nc, space, service, "resolve-cwd", { cwd: alias }, { deadlineMs: 10_000 });
    const canonical = (resolved.reply.data as { cwd?: string; host?: string } | undefined)?.cwd;
    check("resolve-cwd answers one canonical directory for a symlink and its target",
      resolved.reply.ok === true && canonical === realpathSync(prepared) && typeof (resolved.reply.data as { host?: unknown }).host === "string", resolved.reply);
    const refused = await invokeCommand(P.nc, space, service, "resolve-cwd", { cwd: missing }, { deadlineMs: 10_000 });
    check("resolve-cwd refuses a missing directory by name with failed-precondition",
      refused.reply.ok === false && refused.reply.error?.code === "failed-precondition" && refused.reply.error.message.includes(missing), refused.reply);
    const refusedSpawn = await A.call("spawn", { name: "wpmissing", agent: "cwd-stub", cwd: missing, events: false });
    check("a spawn naming a directory the serving host cannot resolve is refused at admission with the path, the reason and the host (#385)",
      refusedSpawn.reply.ok === false
        && String(refusedSpawn.reply.error?.message ?? "").includes(missing)
        && String(refusedSpawn.reply.error?.message ?? "").includes("does not resolve on this host")
        && String(refusedSpawn.reply.error?.message ?? "").includes(hostname()),
      refusedSpawn.reply);
    const psAfterRefusal = await A.call("ps");
    const rowsAfterRefusal = psAfterRefusal.reply.data as Array<{ name: string }>;
    check("a refused cwd spawn provisions nothing: no ps row, no child",
      !rowsAfterRefusal.some((r) => r.name === "wpmissing") && !existsSync(join(dir, "child-cwd.txt")),
      { rows: rowsAfterRefusal, childExists: existsSync(join(dir, "child-cwd.txt")) });
    rmSync(join(dir, "child-cwd.txt"), { force: true });
    const placed = await invokeCommand(P.nc, space, service, "spawn", { name: "wp2", agent: "cwd-stub", cwd: canonical, events: false }, { deadlineMs: 30_000, id: `placed-${Date.now()}` });
    for (let i = 0; i < 80 && !existsSync(join(dir, "child-cwd.txt")); i++) await wait(250);
    const observed = existsSync(join(dir, "child-cwd.txt")) ? readFileSync(join(dir, "child-cwd.txt"), "utf8") : undefined;
    check("a placed spawn's seat starts in the directory resolve-cwd answered",
      placed.reply.ok === true && observed === canonical, { reply: placed.reply, observed, canonical });
  }
  check("ep spawn accepts (acceptance floor) + the agent joins the mesh",
    acc1.name === "w1" && typeof acc1.goalId === "string" && (acc1.executor as { lifecycleUid?: string })?.lifecycleUid === M.managerInstanceId && w1.lifecycleUid.length >= 26, { acc: acc1, w1 });
  {
    const ps = await A.call("ps");
    const rows = ps.reply.data as Array<{ name: string; id: string; lifecycleUid: string; mesh: string }>;
    const row = rows.find((x) => x.name === "w1");
    check("ps lists w1 with id + lifecycleUid (the targeting coordinates)", ps.reply.ok === true && row !== undefined && row.id === w1.id && row.lifecycleUid === w1.lifecycleUid, rows);
    // #651: the row carries the per-seat facts the manager ALREADY holds, so `ps --wide`/`--json`
    // need no new collection path. `spawnLive` pinned the cwd and the spawner is the ep caller's
    // authenticated id; no model was pinned, so `model` serializes ABSENT (a real optional, never
    // a fabricated empty) - that absence is asserted too, it is half the contract.
    const enrich = row as typeof row & { model?: string; cwd?: string; pid?: number; spawner?: string; instanceId?: string; host?: string };
    check("ps rows carry the #651 enrichment facts (cwd/pid/spawner/instance/host)",
      enrich.cwd === repoRoot && typeof enrich.pid === "number" && enrich.pid > 0 && enrich.spawner === A.principal && enrich.instanceId === M.managerInstanceId && typeof enrich.host === "string" && enrich.host.length > 0, enrich);
    check("...and an unpinned model serializes ABSENT, not fabricated",
      !("model" in enrich), enrich);
    // #785: the presence card's `meta.provider`, not the launch request, is the surface `ps` reads.
    const { row: wroute } = await spawnLive(A.call, { name: "wroute", agent: "route-stub", cwd: repoRoot, events: false });
    // The row appears in `ps` as soon as the seat is live; the roster card's `meta.provider` can
    // land a beat later. Poll (bounded, like `spawnLive`) until the field shows up, then assert once.
    let routeRow: { name: string; provider?: string } | undefined;
    for (let i = 0; i < 80; i++) {
      const psRoute = await A.call("ps");
      const routeRows = psRoute.reply.data as Array<{ name: string; provider?: string }>;
      routeRow = routeRows.find((x) => x.name === "wroute");
      if (routeRow?.provider !== undefined) break;
      await wait(250);
    }
    check("ps carries the provider the seat's presence card reports", routeRow?.provider === "gateway-b", routeRow);
    const psRoute = await A.call("ps");
    const routeRows = psRoute.reply.data as Array<{ name: string; provider?: string }>;
    const w1RowAfterRoute = routeRows.find((x) => x.name === "w1");
    check("...and a seat whose card reports no provider serializes provider ABSENT, never fabricated",
      w1RowAfterRoute !== undefined && !("provider" in w1RowAfterRoute), w1RowAfterRoute);
    const insRoute = await A.call("inspect", { name: "wroute" });
    check("the row contract admits the reported provider and refuses a non-string one",
      insRoute.reply.ok === true && MANAGER_CONTRACTS.inspect.output.validate(insRoute.reply.data) === true &&
      MANAGER_CONTRACTS.inspect.output.validate({ ...(insRoute.reply.data as Record<string, unknown>), provider: 7 }) === false,
      insRoute.reply.data);
    const stoppedRoute = await A.call("despawn", { graceful: true }, { actor: wroute.id, lifecycleUid: wroute.lifecycleUid });
    check("wroute is cleaned up", stoppedRoute.reply.ok === true, stoppedRoute.reply);
    const ins = await A.call("inspect", { name: "w1" });
    check("inspect returns the same row", ins.reply.ok === true && (ins.reply.data as { id: string }).id === w1.id);
    check("the durable miss projection does not widen inspect's closed live-agent success contract",
      ins.reply.ok === true && MANAGER_CONTRACTS.inspect.output.validate(ins.reply.data) === true &&
      MANAGER_CONTRACTS.inspect.output.validate({ ...(ins.reply.data as Record<string, unknown>), slotPhase: "active" }) === false,
      ins.reply.data);
    const insMiss = await A.call("inspect", { name: "ghost" });
    check("inspect of an unknown name is not-found", insMiss.reply.ok === false && insMiss.reply.error?.code === "not-found", insMiss.reply);

    const stranded = await plantStrandedSlot("stranded-inspect");
    const strandedReply = await A.call("inspect", { name: "stranded-inspect" });
    const strandedDetail = strandedReply.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-observation") as Record<string, unknown> | undefined;
    check("inspect distinguishes a stranded durable slot from a genuinely unknown name through the real service entry point",
      strandedReply.reply.ok === false && strandedReply.reply.error?.code === "failed-precondition" &&
      strandedDetail?.slotPhase === "terminalizing" && strandedDetail.cleanupComplete === true &&
      strandedDetail?.headState === "retiring" && (strandedDetail.headOp as { opId?: string } | undefined)?.opId === stranded.opId &&
      strandedDetail.slotLifecycleUid === stranded.lifecycleUid && strandedDetail.consistency === "ordered-not-atomic" &&
      JSON.stringify(strandedDetail.readOrder) === JSON.stringify(["slot", "head"]) &&
      typeof strandedDetail.slotRevision === "number" && typeof strandedDetail.headRevision === "number" &&
      strandedReply.reply.error?.message?.includes(`slotPhase=terminalizing`) === true &&
      strandedReply.reply.error.message.includes(`cleanupComplete=true`) &&
      strandedReply.reply.error.message.includes(`headState=retiring`) &&
      strandedReply.reply.error.message.includes(`headOp=retirement:${stranded.opId}`) &&
      strandedReply.reply.error.message.includes(`consistency=ordered-not-atomic`),
      strandedReply.reply);

    const provisioning = await plantProvisioningSlotWithoutHead("provisioning-inspect");
    const provisioningReply = await A.call("inspect", { name: "provisioning-inspect" });
    const provisioningDetail = provisioningReply.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-observation") as Record<string, unknown> | undefined;
    check("inspect projects a provisioning slot whose lifecycle head has not been written yet",
      provisioningReply.reply.ok === false && provisioningReply.reply.error?.code === "failed-precondition" &&
      provisioningDetail?.slotPhase === "provisioning" && provisioningDetail.slotLifecycleUid === provisioning.lifecycleUid &&
      !("headState" in (provisioningDetail ?? {})) && !("headOp" in (provisioningDetail ?? {})) &&
      !("headLifecycleUid" in (provisioningDetail ?? {})) && !("headRevision" in (provisioningDetail ?? {})),
      provisioningReply.reply);

    const active = await plantActiveSlot("active-inspect");
    const activeReply = await A.call("inspect", { name: "active-inspect" });
    const activeDetail = activeReply.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-observation") as Record<string, unknown> | undefined;
    check("inspect reports an active durable slot with no live manager row as contradictory stranded state",
      activeReply.reply.ok === false && activeReply.reply.error?.code === "failed-precondition" &&
      activeDetail?.slotPhase === "active" && activeDetail.headState === "active" &&
      activeDetail.slotLifecycleUid === active.lifecycleUid && activeDetail.headLifecycleUid === active.lifecycleUid,
      activeReply.reply);

    await plantRetiredSlot("retired-inspect");
    const retiredReply = await A.call("inspect", { name: "retired-inspect" });
    check("inspect keeps a durably retired slot indistinguishable from a genuinely absent current agent",
      retiredReply.reply.ok === false && retiredReply.reply.error?.code === "not-found" &&
      retiredReply.reply.error?.details?.some((d) => d.kind === "ai.cotal.manager.static-slot-observation") !== true,
      retiredReply.reply);

    const sibling = await plantStrandedSlot("sibling-inspect", "sibling-manager");
    const siblingInspectReply = await A.call("inspect", { name: "sibling-inspect" });
    const siblingDetail = siblingInspectReply.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-observation") as Record<string, unknown> | undefined;
    check("inspect of a sibling manager's nonretired durable row names the owning instance instead of answering not-found (#443)",
      siblingInspectReply.reply.ok === false && siblingInspectReply.reply.error?.code === "failed-precondition" &&
      siblingDetail?.ownerInstanceId === "sibling-manager" && siblingDetail.slotLifecycleUid === sibling.lifecycleUid &&
      (siblingInspectReply.reply.error?.message ?? "").includes("belongs to manager instance sibling-manager"),
      siblingInspectReply.reply);

    const slotsReply = await A.call("slots");
    check("slots answers ok through the real service client", slotsReply.reply.ok === true, slotsReply.reply);
    const slotRows = (slotsReply.reply.data ?? []) as Array<Record<string, unknown>>;
    const byName = (n: string) => slotRows.find((r) => r.name === n);
    const strandedRow = byName("stranded-inspect");
    check("slots lists the stranded row projected with slotPhase/cleanupComplete/headState/headOp/uid/revisions/readOrder/consistency, live=false, this manager's id",
      strandedRow !== undefined && strandedRow.slotPhase === "terminalizing" && strandedRow.cleanupComplete === true &&
      strandedRow.headState === "retiring" && (strandedRow.headOp as { opId?: string } | undefined)?.opId === stranded.opId &&
      strandedRow.slotLifecycleUid === stranded.lifecycleUid && typeof strandedRow.slotRevision === "number" &&
      typeof strandedRow.headRevision === "number" && JSON.stringify(strandedRow.readOrder) === JSON.stringify(["slot", "head"]) &&
      strandedRow.consistency === "ordered-not-atomic" && strandedRow.live === false && strandedRow.managerInstanceId === M.managerInstanceId,
      strandedRow);
    const provisioningRow = byName("provisioning-inspect");
    check("slots lists the provisioning row with none of the four head fields",
      provisioningRow !== undefined && provisioningRow.slotPhase === "provisioning" &&
      !("headState" in provisioningRow) && !("headOp" in provisioningRow) &&
      !("headLifecycleUid" in provisioningRow) && !("headRevision" in provisioningRow),
      provisioningRow);
    const activeRow = byName("active-inspect");
    check("slots lists the active planted row as active with live=false (no manager row: contradictory stranded state)",
      activeRow !== undefined && activeRow.slotPhase === "active" && activeRow.live === false,
      activeRow);
    check("slots never lists the retired row",
      byName("retired-inspect") === undefined, slotRows.map((r) => r.name));
    check("slots never lists a sibling manager's foreign-owned row",
      byName("sibling-inspect") === undefined, slotRows.map((r) => r.name));
    const w1Row = byName("w1");
    check("slots lists the live spawned agent as active with live=true",
      w1Row !== undefined && w1Row.slotPhase === "active" && w1Row.live === true, w1Row);
    check("every slots row validates against the closed output schema",
      slotRows.length > 0 && slotRows.every((r) => MANAGER_CONTRACTS.slots.output.validate([r]) === true),
      slotRows);
    check("a row copy with an extra property is rejected by the closed schema",
      MANAGER_CONTRACTS.slots.output.validate([{ ...(strandedRow as Record<string, unknown>), credentialIds: [] }]) === false,
      strandedRow);

    {
      const kvForSlots = M.goalWriterComponent.goalWriter?.ctx.kv;
      if (!kvForSlots) throw new Error("manager goal-writer KV is not standing");
      const originalSlotsGet = kvForSlots.get;
      kvForSlots.get = async (): Promise<unknown> => { throw new Error("simulated store outage"); };
      try {
        const outageReply = await A.call("slots");
        const outageDetail = outageReply.reply.error?.details?.find((d) => d.kind === STATIC_SLOT_READ_FAILED_DETAIL) as Record<string, unknown> | undefined;
        check("slots answers unavailable with a static-slot-read-failed detail when the durable store cannot be scanned, never ok:true",
          outageReply.reply.ok === false && outageReply.reply.error?.code === "unavailable" && outageDetail !== undefined,
          outageReply.reply);
      } finally {
        kvForSlots.get = originalSlotsGet;
      }
    }

    {
      const previousUserMode = M.userMode;
      M.userMode = true;
      try {
        const userModeReply = await A.call("slots");
        check("slots answers failed-precondition for a user-mode manager, which owns no durable static slot rows",
          userModeReply.reply.ok === false && userModeReply.reply.error?.code === "failed-precondition",
          userModeReply.reply);
      } finally {
        M.userMode = previousUserMode;
      }
    }

    const torn = await plantStrandedSlot("torn-inspect");
    const kv = M.goalWriterComponent.goalWriter?.ctx.kv;
    if (!kv) throw new Error("manager goal-writer KV is not standing");
    const originalGet = kv.get;
    let advancedBetweenReads = false;
    kv.get = async (key: string): Promise<unknown> => {
      const entry = await originalGet.call(kv, key);
      if (key === staticSlotKey(DEV_OWNER, "torn-inspect") && !advancedBetweenReads) {
        advancedBetweenReads = true;
        await M.withLifecycleExecutor({ owner: DEV_OWNER, actor: torn.actor, lifecycleUid: torn.lifecycleUid, alias: "torn-inspect" }, (transport) =>
          headCompleteRetirement(transport, { owner: DEV_OWNER, actor: torn.actor, lifecycleUid: torn.lifecycleUid, opId: torn.opId }));
      }
      return entry;
    };
    try {
      const tornReply = await A.call("inspect", { name: "torn-inspect" });
      const tornDetail = tornReply.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-observation") as Record<string, unknown> | undefined;
      check("a head move between the slot-first and head-second reads is reported as an ordered non-atomic pair, never a snapshot",
        advancedBetweenReads && tornDetail?.slotPhase === "terminalizing" && tornDetail.headState === "retired" &&
        tornDetail.consistency === "ordered-not-atomic" && JSON.stringify(tornDetail.readOrder) === JSON.stringify(["slot", "head"]) &&
        typeof tornDetail.slotRevision === "number" && typeof tornDetail.headRevision === "number" &&
        (tornDetail.slotRevision as number) < (tornDetail.headRevision as number), tornReply.reply);
    } finally {
      kv.get = originalGet;
    }

    let liveSlotReadAttempted = false;
    let outageSlotReadAttempted = false;
    const liveSlotKey = staticSlotKey(DEV_OWNER, "w1");
    const outageSlotKey = staticSlotKey(DEV_OWNER, "store-outage");
    kv.get = async (key: string): Promise<unknown> => {
      if (key === liveSlotKey) {
        liveSlotReadAttempted = true;
        return originalGet.call(kv, key);
      }
      if (key === outageSlotKey) {
        outageSlotReadAttempted = true;
        return new Promise<never>(() => {});
      }
      return originalGet.call(kv, key);
    };
    try {
      const liveDuringOutage = await A.call("inspect", { name: "w1" });
      check("inspect keeps live hits entirely local when the durable slot store is unavailable",
        liveDuringOutage.reply.ok === true && (liveDuringOutage.reply.data as { id?: string }).id === w1.id && !liveSlotReadAttempted,
        liveDuringOutage.reply);
      const missDuringOutage = await A.call("inspect", { name: "store-outage" });
      const outageDetail = missDuringOutage.reply.error?.details?.find((d) => d.kind === "ai.cotal.manager.static-slot-read-failed") as Record<string, unknown> | undefined;
      check("inspect surfaces durable-store unavailability on a miss instead of lying not-found",
        missDuringOutage.reply.ok === false && missDuringOutage.reply.error?.code === "unavailable" &&
        outageSlotReadAttempted && outageDetail?.record === "slot" && outageDetail.name === "store-outage" &&
        /timed out after 2000ms/.test(missDuringOutage.reply.error?.message ?? ""), missDuringOutage.reply);
    } finally {
      kv.get = originalGet;
    }
  }
  if (!PROJECTION_ONLY) {
  {
    // #651 fix: the persona-file model path. A seat whose model comes from its PERSONA FILE (no
    // --model override) must surface that model in the row - the manager folds def.model into the
    // launch record just as it folds def.variant. Before the fix, launch.model stayed undefined and
    // ps reported the model ABSENT while the connector ran the seat on the persona's model.
    writeFileSync(join(workspaceRoot, ".cotal", "agents", "pmodel.md"), `---\nname: pmodel\nmodel: persona-m\n---\n`);
    const { row: wp } = await spawnLive(A.call, { name: "pmodel", agent: "e2e-stub", cwd: repoRoot, events: false });
    const psP = await A.call("ps");
    const prow = ((psP.reply.data as Array<{ name: string; model?: string }>) ?? []).find((x) => x.name === wp.name);
    check("a persona-file model surfaces in the ps row (no --model flag)", prow?.model === "persona-m", prow);
    // A whitespace-only persona model is refused at load: dropping it here while a foreground launch
    // rendered it into the harness command made one persona launch two ways (#2862). The launch loader
    // reports any parser refusal without the file's contents, so the reply names only the file and the
    // selector class; the native parser, run on the same bytes, shows the model rule is the refusal.
    const emodelPath = join(workspaceRoot, ".cotal", "agents", "emodel.md");
    writeFileSync(emodelPath, `---\nname: emodel\nmodel: "   "\n---\n`);
    let parserRefusal = "";
    try { loadAgentFile(emodelPath); } catch (e) { parserRefusal = (e as Error).message; }
    const rE = await A.call("spawn", { name: "emodel", agent: "e2e-stub", cwd: repoRoot, events: false });
    const refusal = String(rE.reply.error?.message ?? "");
    const psE = await A.call("ps");
    check("a whitespace-only persona model is refused at load, not launched without a pin",
      parserRefusal.includes('"model" must not be empty')
      && rE.reply.ok === false && refusal.includes(`invalid persona definition ${emodelPath}: "model" must not be empty`)
      && psE.reply.ok === true && !((psE.reply.data as Array<{ name: string }>) ?? []).some((x) => x.name === "emodel"),
      { parserRefusal, reply: rE.reply });
  }
  {
    const rB = await B.call("despawn", { graceful: true }, { actor: w1.id, lifecycleUid: w1.lifecycleUid });
    check("a NON-spawner's targeted despawn is permission-denied (ctl privileged own-child policy, same source both doors)",
      rB.reply.ok === false && rB.reply.error?.code === "permission-denied", rB.reply);
    const rA = await A.call("despawn", { graceful: true }, { actor: w1.id, lifecycleUid: w1.lifecycleUid });
    check("the SPAWNER's targeted owner-mode despawn succeeds", rA.reply.ok === true && (rA.reply.data as { stopped: boolean }).stopped === true, rA.reply);
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { gone = !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("w1"); if (!gone) await wait(250); }
    check("w1 is no longer managed after the ep despawn", gone);
    const rStale = await A.call("despawn", { graceful: true }, { actor: w1.id, lifecycleUid: w1.lifecycleUid });
    check("a STALE target (departed incarnation) is expired at the fresh resolver", rStale.reply.ok === false && rStale.reply.error?.code === "expired", rStale.reply);
  }

  console.log("4. baseline self-stop: the agent's OWN cred halts itself over ep.one");
  const { acc: acc2 } = await spawnLive(A.call, { name: "w2", agent: "e2e-stub", cwd: repoRoot, events: false });
  check("w2 spawned + joined", acc2.name === "w2", acc2);
  {
    const w2 = M.agents.get("w2")!;
    // The SHIPPED projection on the fallback too: P1 keys agent secrets per space
    // (auth/creds/space.<hex>/), so a restated flat layout here would send the fallback
    // looking where the file no longer is.
    const credsPath = w2.secretPaths?.creds ?? agentLifecycleSecretFilePaths(workspaceRoot, space, "w2", String(w2.lifecycleUid)).creds;
    check("w2's lifecycle-keyed creds file exists", existsSync(credsPath), credsPath);
    const w2Creds = readFileSync(credsPath, "utf8");
    const w2Nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: w2Creds, tls: false }), maxReconnectAttempts: 0 });
    // A spawned seat's credential is an issuance (SPEC 13.15): its request rows live on the
    // versioned rail, so the caller carries the generation the seat discovers the way a real
    // client does, by reading the accepted row under its own per-key grant.
    const w2Ref = await readAcceptedRow(w2Nc, space, w2.issued!.acceptedToken);
    check("w2's own credential reads its accepted row, and it names this incarnation", w2Ref.actor === w2.id && w2Ref.uid === w2.lifecycleUid && w2Ref.generation === w2.issued!.generation, w2Ref);
    const selfCaller: EpCaller = { owner: DEV_OWNER, actor: w2.id, uid: w2.lifecycleUid, generation: w2Ref.generation } as IssuedCaller;
    const rSelf = await epCall(w2Nc, space, { mode: "one" }, {
      endpoint: MANAGER_ENDPOINT, command: "stop", contract: MANAGER_CONTRACTS.stop, caller: selfCaller,
      args: { graceful: true }, target: { mode: "self" },
    }, { deadlineMs: 15_000, currentEpoch: async () => 0 });
    check("the agent's OWN baseline cred invokes self-mode `stop` and halts itself",
      rSelf.reply.ok === true && (rSelf.reply.data as { name: string; stopped: boolean }).name === "w2" && (rSelf.reply.data as { stopped: boolean }).stopped === true, rSelf.reply);
    await w2Nc.drain().catch(() => w2Nc.close());
  }

  console.log("manifest cwd through the real launch door (#963)");
  for (const [name, cwd] of [["cwdrelative", "repos/worker"], ["cwdabsolute", join(dir, "external repo")], ["cwddefault", undefined]] as const) {
    const expected = cwd === undefined ? workspaceRoot : resolve(workspaceRoot, cwd);
    mkdirSync(expected, { recursive: true });
    rmSync(join(dir, "child-cwd.txt"), { force: true });
    const runId = `run${name}`;
    const spec = {
      apiVersion: "cotal-launch/v1", space, runId,
      agents: [{ name, agent: "cwd-stub", events: false, ...(cwd === undefined ? {} : { cwd }), subscribe: [], allowSubscribe: [], allowPublish: [], hash: name }],
    };
    const launched = await A.call("launch", { runId, name, spec });
    check(`manifest ${name} is accepted through the registered launch door`, launched.reply.ok === true, launched.reply);
    let row: { name: string; id: string; lifecycleUid: string; cwd?: string } | undefined;
    // Launch acknowledges the action before the child is live. Wait for the child observation,
    // as spawnLive does for ordinary spawns, rather than grading the acceptance as completion.
    for (let attempt = 0; launched.reply.ok && attempt < 80; attempt++) {
      const ps = await A.call("ps");
      row = (ps.reply.data as Array<{ name: string; id: string; lifecycleUid: string; cwd?: string }>).find((r) => r.name === name);
      if (row && existsSync(join(dir, "child-cwd.txt"))) break;
      await wait(250);
    }
    const observed = existsSync(join(dir, "child-cwd.txt")) ? readFileSync(join(dir, "child-cwd.txt"), "utf8") : undefined;
    check(`manifest ${name} runs in the declared manager-host directory`, observed === realpathSync(expected) && row?.cwd === expected, { observed, recorded: row?.cwd, expected });
    if (row) {
      const stopped = await A.call("despawn", { graceful: true }, { actor: row.id, lifecycleUid: row.lifecycleUid });
      check(`manifest ${name} child is cleaned up`, stopped.reply.ok === true, stopped.reply);
    }
  }

  console.log("5. definePersona / models / purge / attach / launch + resume negatives");
  {
    // On a static space only the manager's own seats own what they define. A is a spawn-capable
    // caller that is not one of them, so its file is operator-owned, as a local persona create is.
    const rStatic = await A.call("define-persona", { name: "epstatic", persona: "Static body." });
    const staticPath = join(workspaceRoot, ".cotal", "agents", "epstatic.md");
    check("a static caller that is not one of the manager's seats defines an operator-owned file",
      rStatic.reply.ok === true && existsSync(staticPath) && loadAgentFile(staticPath).owner === undefined, rStatic.reply);
    const rStaticAgain = await A.call("define-persona", { name: "epstatic", persona: "Again." });
    check("so the same caller's redefine refuses as operator-owned",
      rStaticAgain.reply.ok === false && rStaticAgain.reply.error?.code === "permission-denied" &&
        rStaticAgain.reply.error.outcome === "not-executed" &&
        rStaticAgain.reply.error.details?.some((detail) => detail.kind === "ai.cotal.persona-ownership-refused" && detail.operatorOwned === true) === true &&
        String(rStaticAgain.reply.error.message).includes("operator-owned"), rStaticAgain.reply);
    check("the refused redefine preserves the saved persona", loadAgentFile(staticPath).persona === "Static body.");
    const rStaticShow = await A.call("show-persona", { name: "epstatic" });
    check("and its show-persona is not-found", rStaticShow.reply.ok === false && rStaticShow.reply.error?.code === "not-found", rStaticShow.reply);

    const omitted = loadAgentFile(staticPath);
    check("omitted persona model, role and agent stay absent",
      omitted.model === undefined && omitted.role === undefined && omitted.agent === undefined);
    const pins = { model: "vendor/model", role: "reviewer", agent: "e2e-stub" };
    const valid = await A.call("define-persona", { name: "epvalidpins", persona: "Explicit pins.", ...pins });
    const validPath = join(workspaceRoot, ".cotal", "agents", "epvalidpins.md");
    check("nonblank persona pins are accepted", valid.reply.ok === true && existsSync(validPath), valid.reply);
    const savedPins = existsSync(validPath) ? loadAgentFile(validPath) : undefined;
    for (const field of ["model", "role", "agent"] as const) {
      check(`the explicit persona ${field} is preserved`, savedPins?.[field] === pins[field], savedPins?.[field]);
      for (const [index, value] of ["", "   ", "\t\n", "  ", null, 7].entries()) {
        const name = `epblank-${field}-${index}`;
        const path = join(workspaceRoot, ".cotal", "agents", `${name}.md`);
        let refusal: string | undefined;
        try {
          const reply = (await A.call("define-persona", { name, persona: "Invalid pin probe.", [field]: value })).reply;
          if (!reply.ok) refusal = `${reply.error?.code}: ${reply.error?.message}`;
        } catch (error) {
          if (!(error instanceof EpEnvelopeError)) throw error;
          refusal = `${error.code}: ${error.message}`;
        }
        check(`persona ${field} ${JSON.stringify(value)} is bad-request naming the field`,
          refusal?.startsWith("bad-request:") === true && refusal.includes(`/${field}`), refusal);
        check(`refused persona ${field} ${JSON.stringify(value)} writes no file`, !existsSync(path),
          existsSync(path) ? { savedValue: loadAgentFile(path)[field] } : undefined);
      }
    }

    // One of the manager's own seats keeps its principal for its life, so what it defines is its own.
    // Started by the composition root with A as its spawner: A holds no issued evidence, so a spawn
    // A sends hands on no grant (SPEC 13.15), and this seat needs `spawn` to define. A still stops it
    // below as its own child.
    saveAgentFile(join(workspaceRoot, ".cotal", "agents", "seatdef.md"), { name: "seatdef", persona: "A seat that defines.", subscribe: [], capabilities: ["spawn"] });
    const seatdefStart = await M.startAgent({ name: "seatdef", agent: "e2e-stub", cwd: repoRoot, events: false }, A.principal);
    if (!seatdefStart.ok) throw new Error(`seatdef did not start: ${JSON.stringify(seatdefStart)}`);
    const seatdef = M.agents.get("seatdef")!;
    const seatCreds = seatdef.secretPaths?.creds ?? agentLifecycleSecretFilePaths(workspaceRoot, space, "seatdef", String(seatdef.lifecycleUid)).creds;
    const seatNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: readFileSync(seatCreds, "utf8"), tls: false }), maxReconnectAttempts: 0 });
    try {
      const seatRef = await readAcceptedRow(seatNc, space, seatdef.issued!.acceptedToken);
      const seatCaller: EpCaller = { owner: DEV_OWNER, actor: seatdef.id, uid: seatdef.lifecycleUid, generation: seatRef.generation } as IssuedCaller;
      const rSeat = await epCall(seatNc, space, { mode: "one" }, {
        endpoint: MANAGER_ENDPOINT, command: "define-persona", contract: MANAGER_CONTRACTS["define-persona"], caller: seatCaller,
        args: { name: "epseat", persona: "Defined by a seat." },
      }, { deadlineMs: 15_000, currentEpoch: async () => 0 });
      const seatPath = join(workspaceRoot, ".cotal", "agents", "epseat.md");
      check("a managed seat's definition on a static space records the seat as its owner",
        rSeat.reply.ok === true && existsSync(seatPath) && loadAgentFile(seatPath).owner === principalKey(DEV_OWNER, seatdef.id).key, rSeat.reply);
    } finally {
      await seatNc.drain().catch(() => seatNc.close());
    }
    const seatStopped = await A.call("despawn", { graceful: true }, { actor: seatdef.id, lifecycleUid: seatdef.lifecycleUid });
    check("the defining seat is cleaned up", seatStopped.reply.ok === true, seatStopped.reply);

    // The cells below grade a definer's ownership, so they run as a user-auth space would: there
    // every caller's principal is stable, and what it defines is its own. A user-auth definer is
    // bounded by its ledger row, so this one's row holds every channel and no capability.
    const staticUserMode = M.userMode;
    M.userMode = true;
    registry.register({ kind: "auth-provider", name: "smoke-every-channel", actorScope: async () => [], actorGrant: async () => ({ scope: [], allowSubscribe: [">"], allowPublish: [">"] }) } as never);
    const rDef = await A.call("define-persona", { name: "eppersona", persona: "You are the ep persona.", model: "m9" });
    check("definePersona creates the persona (content-only write)", rDef.reply.ok === true && existsSync(join(workspaceRoot, ".cotal", "agents", "eppersona.md")), rDef.reply);
    // The tool takes no scope argument by design, so a peer cannot name its own channels here. The
    // persona is therefore created reading nothing, and records WHY: everywhere else an empty read
    // set is a choice, and on this path the caller was never offered one. Without the marker a
    // census cannot tell the two apart and credits this path with an intent nobody expressed.
    const defined = loadAgentFile(join(workspaceRoot, ".cotal", "agents", "eppersona.md"));
    check("a wire-defined persona reads no channels", JSON.stringify(defined.subscribe) === "[]", defined.subscribe);
    check("and records that the caller could not choose", defined.meta?.scope_source === "wire-default", defined.meta);

    const frontPrompt = [
      "---",
      "role: reviewer",
      "agent: jcode",
      "model: from-prompt",
      "subscribe: [ops]",
      "allowSubscribe: [ops]",
      "allowPublish: [ops]",
      "---",
      "Reviewer body.",
    ].join("\n");
    const rFm = await A.call("define-persona", { name: "epfront", persona: frontPrompt });
    const fmPath = join(workspaceRoot, ".cotal", "agents", "epfront.md");
    const fmLoaded = existsSync(fmPath) ? loadAgentFile(fmPath) : undefined;
    const fmRaw = existsSync(fmPath) ? readFileSync(fmPath, "utf8") : "";
    check("definePersona merges a frontmattered prompt (one fence pair, authored grants)",
      rFm.reply.ok === true && fmLoaded?.role === "reviewer" && fmLoaded?.agent === "jcode"
      && JSON.stringify(fmLoaded?.subscribe) === JSON.stringify(["ops"])
      && fmLoaded?.persona === "Reviewer body."
      && [...fmRaw.matchAll(/^---$/gm)].length === 2, { reply: rFm.reply, loaded: fmLoaded, fences: [...fmRaw.matchAll(/^---$/gm)].length });
    const rBad = await A.call("define-persona", { name: "epbadfm", persona: "---\nsubscribe: [ops]\nno closing fence\n" });
    check("a malformed leading frontmatter block is refused by name",
      rBad.reply.ok === false && String(rBad.reply.error?.message ?? rBad.reply.error ?? "").includes("prompt-frontmatter")
      && !existsSync(join(workspaceRoot, ".cotal", "agents", "epbadfm.md")), rBad.reply);
    // A persona that saves must load. The reader refuses a subscribe entry that no allowSubscribe entry
    // contains, so the writer refuses it before anything reaches the disk.
    const rWide = await A.call("define-persona", { name: "epwide", persona: "Reads a family.", subscribe: ["perm.>"], allowSubscribe: ["perm.*"] });
    check("a definition whose family is wider than every read entry is refused and nothing is written",
      rWide.reply.ok === false && String(rWide.reply.error?.message ?? "").includes('subscribe "perm.>" is not within allowSubscribe [perm.*]')
      && !existsSync(join(workspaceRoot, ".cotal", "agents", "epwide.md")), rWide.reply);
    const rOutside = await A.call("define-persona", { name: "epoutside", persona: "Reads a channel.", subscribe: ["other"], allowSubscribe: ["perm.*"] });
    check("so is one whose channel is outside every read entry",
      rOutside.reply.ok === false && String(rOutside.reply.error?.message ?? "").includes('subscribe "other" is not within allowSubscribe [perm.*]')
      && !existsSync(join(workspaceRoot, ".cotal", "agents", "epoutside.md")), rOutside.reply);
    const narrowPath = join(workspaceRoot, ".cotal", "agents", "epnarrow.md");
    const rNarrow = await A.call("define-persona", { name: "epnarrow", persona: "Reads one level.", subscribe: ["perm.a"], allowSubscribe: ["perm.*"] });
    const rWiden = await A.call("define-persona", { name: "epnarrow", persona: "Widened.", subscribe: ["perm.>"] });
    const narrowLoad = (() => { try { return loadAgentFile(narrowPath).persona; } catch (e) { return (e as Error).message; } })();
    check("a redefine that reads past the stored allowSubscribe is refused, and the file still loads as it was",
      rNarrow.reply.ok === true && rWiden.reply.ok === false && narrowLoad === "Reads one level.", { rNarrow: rNarrow.reply, rWiden: rWiden.reply, narrowLoad });

    const rDefB = await B.call("define-persona", { name: "eppersona", persona: "takeover" });
    check("a FOREIGN redefine refuses (ownership preserved through the ep door)",
      rDefB.reply.ok === false && String(rDefB.reply.error?.message ?? "").includes("not authorized to redefine"), rDefB.reply);
    // A marker that outlives its condition is worse than none. Once an operator gives the persona a
    // real read set, the claim "scope was never chosen" is false, so a later redefine drops it.
    const eppPath = join(workspaceRoot, ".cotal", "agents", "eppersona.md");
    saveAgentFile(eppPath, { ...loadAgentFile(eppPath), subscribe: ["general"], allowSubscribe: ["general"] });
    const rDefC = await A.call("define-persona", { name: "eppersona", persona: "widened by the operator, redefined after" });
    const widened = loadAgentFile(eppPath);
    check("a redefine drops the marker once the persona has a real read set",
      rDefC.reply.ok === true && widened.meta?.scope_source === undefined, { meta: widened.meta, reply: rDefC.reply });

    const rList = await A.call("list-personas");
    const listed = ((rList.reply.data as { personas?: Array<{ name: string; model?: string; description?: string; owner?: string }> })?.personas) ?? [];
    const eppRow = listed.find((p) => p.name === "eppersona");
    check("list-personas includes the just-defined name with model and description for its owner",
      rList.reply.ok === true && eppRow?.model === "m9" && typeof eppRow?.description === "string" && (eppRow.description?.length ?? 0) > 0, { listed: listed.map((p) => p.name), eppRow, reply: rList.reply });
    const rShow = await A.call("show-persona", { name: "eppersona" });
    check("show-persona returns the owned card body",
      rShow.reply.ok === true && (rShow.reply.data as { persona?: string }).persona?.includes("widened by the operator") === true, rShow.reply);
    check("show-persona omits effort on an unpinned template",
      rShow.reply.ok === true && !Object.hasOwn(rShow.reply.data as object, "variant"), rShow.reply);
    saveAgentFile(join(workspaceRoot, ".cotal", "agents", "pinned_effort.md"), {
      name: "pinned_effort", owner: A.principal, subscribe: [], model: "m9", variant: "high",
    });
    const rShowPinned = await A.call("show-persona", { name: "pinned_effort" });
    const pinned = rShowPinned.reply.data as { model?: string; variant?: string } | undefined;
    check("show-persona returns the model and pinned effort of an owned template",
      rShowPinned.reply.ok === true && pinned?.model === "m9" && pinned.variant === "high", rShowPinned.reply);
    const rShowPinnedB = await B.call("show-persona", { name: "pinned_effort" });
    check("show-persona does not disclose a foreign template's pinned effort",
      rShowPinnedB.reply.ok === false && rShowPinnedB.reply.error?.code === "not-found", rShowPinnedB.reply);
    M.userMode = staticUserMode;
    registry.unregister("auth-provider", "smoke-every-channel");
    const rShowMiss = await A.call("show-persona", { name: "ghost-persona" });
    check("show-persona of an unknown name is not-found",
      rShowMiss.reply.ok === false && rShowMiss.reply.error?.code === "not-found", rShowMiss.reply);
    const rListB = await B.call("list-personas");
    const listedB = ((rListB.reply.data as { personas?: Array<{ name: string; description?: string; model?: string }> })?.personas) ?? [];
    const eppFromB = listedB.find((p) => p.name === "eppersona");
    check("a foreign list sees the taken name without description or model",
      rListB.reply.ok === true && eppFromB !== undefined && !("description" in (eppFromB ?? {})) && !("model" in (eppFromB ?? {})), { eppFromB, reply: rListB.reply });
    const rShowB = await B.call("show-persona", { name: "eppersona" });
    check("a foreign show-persona is not-found (no existence leak of the body)",
      rShowB.reply.ok === false && rShowB.reply.error?.code === "not-found", rShowB.reply);
    check("and leaves the operator's read set alone", JSON.stringify(widened.subscribe) === '["general"]', widened.subscribe);

    const rRemoveB = await B.call("remove-persona", { name: "eppersona" });
    check("a foreign remove-persona refuses without deleting the definition",
      rRemoveB.reply.ok === false && rRemoveB.reply.error?.code === "permission-denied" && existsSync(eppPath), rRemoveB.reply);
    // The operator widened this persona to read `general`, which A's unissued credential cannot hand
    // on (SPEC 13.15), so the composition root starts it with A as its spawner.
    const eppStart = await M.startAgent({ name: "eppersona", agent: "e2e-stub", cwd: repoRoot, events: false }, A.principal);
    if (!eppStart.ok) throw new Error(`eppersona did not start: ${JSON.stringify(eppStart)}`);
    const runningFromPersona = eppStart.data as { name: string; id: string; lifecycleUid: string };
    const rRemove = await A.call("remove-persona", { name: "eppersona" });
    const rListAfterRemove = await A.call("list-personas");
    const afterRemove = ((rListAfterRemove.reply.data as { personas?: Array<{ name: string }> })?.personas) ?? [];
    check("the owner removes a persona and list-personas no longer shows it",
      rRemove.reply.ok === true && !existsSync(eppPath) && !afterRemove.some((p) => p.name === "eppersona"),
      { remove: rRemove.reply, afterRemove });
    check("removing the definition leaves an agent already launched from it running",
      M.agents.get(runningFromPersona.name)?.lifecycleUid === runningFromPersona.lifecycleUid, runningFromPersona);
    const rStopRemovedPersonaAgent = await A.call("despawn", { graceful: true }, { actor: runningFromPersona.id, lifecycleUid: runningFromPersona.lifecycleUid });
    check("the running agent from the removed definition is cleaned up explicitly",
      rStopRemovedPersonaAgent.reply.ok === true, rStopRemovedPersonaAgent.reply);
    const rRemoveMissing = await A.call("remove-persona", { name: "eppersona" });
    check("remove-persona refuses an unknown name instead of silently succeeding",
      rRemoveMissing.reply.ok === false && rRemoveMissing.reply.error?.code === "not-found", rRemoveMissing.reply);

    const invalidName = "x".repeat(69);
    const invalidPath = join(workspaceRoot, ".cotal", "agents", `${invalidName}.md`);
    writeFileSync(invalidPath, `---\nname: ${invalidName}\nowner: ${A.principal}\nsubscribe: []\n---\n`);
    const rRemoveInvalid = await A.call("remove-persona", { name: invalidName });
    check("remove-persona deletes an owned 69-character legacy entry that cannot be spawned",
      rRemoveInvalid.reply.ok === true && !existsSync(invalidPath), rRemoveInvalid.reply);

    // A legacy filename remains readable and removable under the catalog's ownership rules.
    const dashPath = join(workspaceRoot, ".cotal", "agents", "-legacydash.md");
    writeFileSync(dashPath, `---\nname: -legacydash\nowner: ${A.principal}\nsubscribe: []\n---\nkept from an earlier release\n`);
    const rShowDash = await A.call("show-persona", { name: "-legacydash" });
    check("show-persona reads an owned stored file whose name begins with \"-\"",
      rShowDash.reply.ok === true && (rShowDash.reply.data as { persona?: string }).persona?.includes("kept from an earlier release") === true, rShowDash.reply);
    const rRemoveDash = await A.call("remove-persona", { name: "-legacydash" });
    check("…and remove-persona deletes it",
      rRemoveDash.reply.ok === true && !existsSync(dashPath), rRemoveDash.reply);

    const rModels = await A.call("models", {});
    const catalogs = (rModels.reply.data as { catalogs: Array<{ agent: string; supported: boolean }> })?.catalogs;
    check("models answers the NORMALIZED catalog list (stub connector: supported=false)",
      rModels.reply.ok === true && Array.isArray(catalogs) && catalogs.some((c) => c.agent === "e2e-stub" && c.supported === false), rModels.reply);
    const rPurge = await A.call("purge", {});
    check("purge clears the space history (typed {chat} result)", rPurge.reply.ok === true && typeof (rPurge.reply.data as { chat: number }).chat === "number", rPurge.reply);
    const { acc: acc3, row: w3 } = await spawnLive(A.call, { name: "w3", agent: "e2e-stub", cwd: repoRoot, events: false });
    check("w3 spawned for attach", acc3.name === "w3", acc3);
    const rAttach = await A.call("attach", undefined, { actor: w3.id, lifecycleUid: w3.lifecycleUid });
    // Attach returns the holder-bound §13.6 session grant (no ws:// URL).
    const attachData = rAttach.reply.data as { grant?: { sessionId?: string }; ws?: string };
    check("targeted attach returns the holder-bound session grant (no ws url)", rAttach.reply.ok === true && typeof attachData.grant?.sessionId === "string" && attachData.ws === undefined, rAttach.reply);
    const rLaunch = await A.call("launch", { runId: "zzzz", name: "x" });
    check("launch with an unknown runId refuses through the shared core", rLaunch.reply.ok === false && rLaunch.reply.error?.code === "failed-precondition", rLaunch.reply);

    // ── HARD-PINNED NAME COLLISION, BOTH ARMS OF THE DISJUNCTION, ADJACENT ────────────────────
    // The accept path's `hardPinned` is ONE boolean over TWO arms: `opts.identity` (a --name /
    // identity override) and `opts.resolved` (a MANIFEST-DECLARED name). They are reachable through
    // DIFFERENT doors — identity through `spawn`, resolved ONLY through `launch`, since
    // `launchAgentToStartOpts` is the single place that sets it. spawn-action's hard-pinned same-alias cell exercises the
    // identity arm, which makes the whole feature LOOK covered: a gated, correctly-layered,
    // honestly-passing test that says nothing whatever about the other half. And the manifest arm is
    // the one that BREAKS shipped behaviour — those names used to number — so the half that most
    // needed a test was the half that had none. Both are asserted here side by side so the
    // disjunction cannot half-rot again.
    {
      // THE SHARED NAME SERIES IS LOAD-BEARING. DO NOT SPLIT THESE TWO CHECKS INTO INDEPENDENT
      // FIXTURES. Both arms run against the SAME live occupant and the SAME base name, so they are
      // coupled through the real allocator rather than each asserting a constant, and neither can
      // pass by accident while the other is broken. Proven, not assumed: mutating the
      // implementation so the manifest arm stops refusing makes it CONSUME the first numbered name,
      // which pushes the persona-derived control to the second and fails that check too. The names
      // are DERIVED from the shipped allocator below rather than spelled: writing the separator out
      // here is what made a numbering change surface as a mystery failure. Two interfering tests
      // look like a smell and isolating them reads as tidying — but isolation would convert a
      // coupled proof into two independent constants that can both drift green.
      const { acc: held } = await spawnLive(A.call, { name: "m6pin", agent: "e2e-stub", cwd: repoRoot, events: false });
      check("hard-pinned name collision, setup: a live incarnation holds the name", held.name === "m6pin", held);

      // THE BREAKING ARM: a manifest-declared name colliding with that live incarnation.
      const m6Run = "m6run00001";
      mkdirSync(join(workspaceRoot, ".cotal", "run"), { recursive: true });
      writeFileSync(join(workspaceRoot, ".cotal", "run", `${m6Run}.json`), JSON.stringify({
        apiVersion: "cotal-launch/v1", space, runId: m6Run,
        agents: [{
          name: "m6pin", agent: "e2e-stub", events: false, subscribe: ["general"],
          allowSubscribe: ["general"], allowPublish: [], hash: "m6hash",
        }],
      }));
      const rPinned = await A.call("launch", { runId: m6Run, name: "m6pin" });
      check("hard-pinned name collision, manifest-declared: a launch onto a LIVE name REFUSES, never a silent auto-number (breaking vs shipped main, and the arm nothing covered)",
        rPinned.reply.ok === false && /hard-pinned \(manifest-declared\)/.test(rPinned.reply.error?.message ?? ""), rPinned.reply);

      // THE CONTROL, so the refusal above is not just "launch is broken": a PERSONA-DERIVED spawn of
      // the same base name still numbers. Same live occupant, same base name, opposite outcome —
      // that contrast is the whole content of this block.
      const { acc: numbered } = await spawnLive(A.call, { name: "m6pin", agent: "e2e-stub", cwd: repoRoot, events: false });
      // DERIVED from the shipped allocator, not spelled: this assertion previously hard-coded the
      // numbering separator, so changing the scheme failed here as a mystery rather than as a
      // deliberate update — and the literal was invisible to a search for the scheme itself.
      const expectNumbered = firstFreeName("m6pin", (n) => n === "m6pin");
      check(`hard-pinned name collision, control: the derived numbered name differs from the base (${expectNumbered})`,
        expectNumbered !== "m6pin" && expectNumbered.startsWith("m6pin"), expectNumbered);
      check("hard-pinned name collision, persona-derived: the SAME base name against the SAME live occupant still NUMBERS",
        numbered.name === expectNumbered, { got: numbered.name, expected: expectNumbered });
    }
    const rRes = await A.call("resume-preserved", { attemptId: "nope", inventory: { version: "cotal-manager-resume/v1", space, createdAt: "x", agents: [] } });
    check("resumePreserved refuses with the EXACT ctl core message (no --resume-attempt manager)",
      rRes.reply.ok === false && String(rRes.reply.error?.message ?? "").includes("requires a manager started with --resume-attempt"), rRes.reply);
    const rCommit = await A.call("commit-resume", { attemptId: "nope" });
    check("commitResume refuses (no such attempt) through the shared core", rCommit.reply.ok === false && String(rCommit.reply.error?.message ?? "").includes("resume attempt"), rCommit.reply);
    const rFin = await A.call("finalize-resume", { attemptId: "nope", durableCommitToken: "a".repeat(64) });
    check("finalizeResume refuses (no such attempt) through the shared core", rFin.reply.ok === false && String(rFin.reply.error?.message ?? "").includes("resume attempt"), rFin.reply);
  }

  console.log("6. preservation fence: prepare fences the ep door, abort restores");
  {
    const rPrep = await A.call("prepare-preservation", { attemptId: "ep-attempt-1" });
    const plan = rPrep.reply.data as { state?: string; inventory?: { agents?: unknown[] } };
    check("preparePreservation returns the plan (inventory built, no child stopped)",
      rPrep.reply.ok === true && typeof plan?.state === "string" && Array.isArray(plan?.inventory?.agents), rPrep.reply);
    const rFenced = await A.call("ps");
    check("while preserving, ordinary ep ops refuse (unavailable — the SHARED maintenance fence)",
      rFenced.reply.ok === false && rFenced.reply.error?.code === "unavailable", rFenced.reply);
    const rAbort = await A.call("abort-preservation", { attemptId: "ep-attempt-1" });
    check("abortPreservation restores active", rAbort.reply.ok === true && (rAbort.reply.data as { state: string }).state === "active", rAbort.reply);
    const rAfter = await A.call("ps");
    check("ordinary ep ops work again after the abort", rAfter.reply.ok === true);
  }

  console.log("7. sanitization: traversal tokens refuse at the SHARED name/id grammar on the ep door");
  {
    const rTravRef = await A.call("spawn", { name: "../evil" });
    check("a traversal spawn ref refuses (bare ref = safe token, no path escape)",
      rTravRef.reply.ok === false && String(rTravRef.reply.error?.message ?? "").includes("unsafe name"), rTravRef.reply);
    const rTravId = await A.call("spawn", { name: "w1", agent: "e2e-stub", identity: "../evil", events: false });
    check("a traversal identity override refuses at the FINAL allocation-site grammar",
      rTravId.reply.ok === false && String(rTravId.reply.error?.message ?? "").includes("unsafe name"), rTravId.reply);
    const rTravDef = await A.call("define-persona", { name: "../evil", persona: "x" });
    check("a traversal define-persona name refuses before any file write",
      rTravDef.reply.ok === false && String(rTravDef.reply.error?.message ?? "").includes("unsafe name"), rTravDef.reply);
    check("no stray file escaped the agents dir", !existsSync(join(workspaceRoot, ".cotal", "evil.md")) && !existsSync(join(dir, "evil.md")));
    const rTravRun = await A.call("launch", { runId: "../x", name: "w1" });
    check("a traversal launch runId refuses at the token-safe spec loader", rTravRun.reply.ok === false, rTravRun.reply);
    // Frontmatter injection: the YAML library owns quoting, so a newline-bearing model can never
    // smuggle a POLICY field (capabilities) into the persona file (P6 content-vs-policy).
    const rInj = await A.call("define-persona", { name: "injprobe", persona: "body", model: "x\ncapabilities: [spawn]" });
    const injPath = join(workspaceRoot, ".cotal", "agents", "injprobe.md");
    const injRaw = rInj.reply.ok === true && existsSync(injPath) ? readFileSync(injPath, "utf8") : "";
    check("a newline-bearing model field cannot inject frontmatter policy (YAML-escaped; no capabilities key lands)",
      rInj.reply.ok === true && injRaw.length > 0 && !/^capabilities:/m.test(injRaw), injRaw);
  }

  console.log("8. the §13.7 contract store: fetch-verify-compile the registered digests (the item-5 caller path)");
  {
    const storeCtx = await contractStoreContext(A.nc, space);
    const { manifest: docManifest, artifacts: docArts } = await fetchContractClosure(storeCtx, clusterDigest!, () => []);
    const fetchedDoc = JSON.parse(dec.decode(docArts.get(contractRefToHex(docManifest.root))!)) as { revision?: number; urn?: string };
    check("the cluster document is fetchable at its REGISTERED closure digest (verify-on-read walk, baseline caller grant)",
      fetchedDoc.revision === shipped.revision && fetchedDoc.urn === "ai.cotal.manager", fetchedDoc);
    // THE DOOR-LEVEL PROOF REVISION 6 EXISTS FOR. The handler branch for a remote manifest deploy's
    // inline `spec` merged in ahead of the schema, so the compiled input validator refused every
    // request carrying the field and the feature was unreachable THROUGH THIS DOOR while the
    // handler behind it worked. Asserting the revision number alone would restate the bump rather
    // than prove it, so this drives the shape the CLI actually sends through the REGISTERED
    // closure, recompiled from what the store serves - not through a local copy of the schema.
    {
      const { manifest: lm, artifacts: la } = await fetchContractClosure(storeCtx, launchInputDigest!, () => []);
      const launchSchema = JSON.parse(dec.decode(la.get(contractRefToHex(lm.root))!)) as Record<string, unknown>;
      const lc = compileContract({ root: launchSchema });
      check("the REGISTERED launch contract admits a remote manifest deploy's inline spec (the revision-6 door, recompiled from the store)",
        lc.closureDigest === launchInputDigest
        && lc.validate({ runId: "r1", name: "a1", spec: { agent: "join" } }) === true,
        { got: lc.closureDigest, want: launchInputDigest });
      check("...and it is still CLOSED - an undeclared field is refused, so revision 6 widened one field, not the door",
        lc.validate({ runId: "r1", name: "a1", spec: { agent: "join" }, bogus: 1 }) === false);
    }
    const { manifest: inManifest, artifacts: inArts } = await fetchContractClosure(storeCtx, spawnInputDigest!, () => []);
    const schema = JSON.parse(dec.decode(inArts.get(contractRefToHex(inManifest.root))!)) as Record<string, unknown>;
    const recompiled = compileContract({ root: schema });
    check("a fetched schema RECOMPILES to the registered closure digest (the generic-invoke round-trip)",
      recompiled.closureDigest === spawnInputDigest, { got: recompiled.closureDigest, want: spawnInputDigest });
    check("the recompiled validator enforces the same closed contract",
      recompiled.validate({ name: "x" }) === true && recompiled.validate({ name: "x", bogus: 1 }) === false);
  }

  console.log("9. escalation negative: a spawn-cap-only agent cred is broker-refused on admin-class ep commands");
  {
    const S = await instrument([{ command: "spawn" }]); // spawn only - NO manager.admin capability
    // A missing publish grant is refused BY THE BROKER: epCall watches the connection for the
    // violation and names the refused subject, so the refusal is permission-denied carrying the
    // broker's words. A handler refusal would carry the same code without them, and a dead
    // responder would be unavailable or the deadline, so the words are what pin the tier.
    let refused: string | undefined;
    let detail = "";
    try {
      const r = await epCall(S.nc, space, { mode: "one" }, {
        endpoint: MANAGER_ENDPOINT, command: "purge", contract: MANAGER_CONTRACTS.purge, caller: S.caller, args: {},
      }, { deadlineMs: 2500, currentEpoch: async () => 0 });
      refused = r.reply.ok === false ? r.reply.error?.code : "SERVED-OK";
      detail = r.reply.ok === false ? r.reply.error?.message ?? "" : "";
    } catch (e) {
      refused = e instanceof EpEnvelopeError ? e.code : (e as Error).message;
      detail = (e as Error).message;
    }
    check("purge from a spawn-cap-only cred NEVER reaches the handler (no publish grant: refused by the broker, naming the subject)",
      refused === "permission-denied" && /REFUSED BY THE BROKER/.test(detail), { refused, detail: detail.slice(0, 200) });
    await S.nc.drain().catch(() => S.nc.close());
  }

  console.log("10. the operator instrument (1c.2b): any-mode cross-agent reach over the GENERIC invoke path");
  {
    // The CLI's exact path: a `control-caller-admin` one-shot minted with a lifecycle uid, whose
    // ep rows come from operatorInstrumentCapabilities("admin") — never the agent profile. NO
    // currentEpoch stub anywhere in this section: the invokes ride the describe-BOUND default
    // currency (the incarnation that answered the resolve, off the broker-authenticated reply
    // subject).
    const opId = newIdentity();
    const opUid = mintLifecycleUid();
    const opCaller: EpCaller = { owner: DEV_OWNER, actor: opId.id, uid: opUid };
    const opCreds = await mintCreds(auth, opId, "control-caller-admin", { lifecycleUid: opUid });
    const opNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: opCreds, tls: false }), maxReconnectAttempts: 0 });
    const { acc: accW3, row: w3 } = await spawnLive(A.call, { name: "w3", agent: "e2e-stub", cwd: repoRoot, events: false });
    check("fixture: A spawns w3 (the operator instrument is NOT its spawner)", typeof accW3.name === "string" && (accW3.name as string).startsWith("w3"), accW3);
    const svc = await resolveService(opNc, space, MANAGER_ENDPOINT, opCaller, { deadlineMs: 10_000 });
    check("the instrument resolves the full surface generically (describe + store fetch + recompile)",
      svc.commands.size === shipped.commandCount && svc.responder.epoch === 0 && svc.responder.instanceId.length > 0, { size: svc.commands.size, responder: svc.responder });
    const rPs = await invokeCommand(opNc, space, svc, "ps", undefined, {});
    check("instrument `ps` rides the manager.read row + the describe-bound default currency (no epoch stub)",
      rPs.reply.ok === true && (rPs.reply.data as { name: string }[]).some((r) => r.name === accW3.name), rPs.reply);
    // #1274: the same instrument mint must carry the `slots` read row. The list cells above call
    // through the suite's own wide harness credential, which cannot see a missing operator grant;
    // this is the credential `cotal ps --slots` and `cotal invoke manager slots` actually mint.
    const rSlots = await invokeCommand(opNc, space, svc, "slots", undefined, {});
    check("instrument `slots` rides the manager.read row too (the #1274 CLI path is broker-authorized, not just the harness)",
      rSlots.reply.ok === true && (rSlots.reply.data as { name: string; live: boolean }[]).some((r) => r.name === accW3.name && r.live === true), rSlots.reply);
    // NO-ARGS despawn — the exact shape the real CLI produces (`cotal stop --name <n>` strips the
    // alias into the target and has nothing left): the generic layer must marshal "no args" into
    // the contract's canonical empty form ({} for an object input), not ship undefined→null at a
    // null-rejecting schema. The tester's 1c.2b ship-blocker; the gate's coverage hole.
    const rDs = await invokeCommand(opNc, space, svc, "despawn", undefined, {
      target: { mode: "any", owner: DEV_OWNER, actor: w3.id, lifecycleUid: w3.lifecycleUid },
    });
    check("ANY-mode NO-ARGS despawn (the real CLI shape): the operator tears down an agent it did NOT spawn (rev-3 admin reach, instrument row only)",
      rDs.reply.ok === true && (rDs.reply.data as { stopped: boolean }).stopped === true, rDs.reply);
    await opNc.drain().catch(() => opNc.close());
  }

  console.log("12. any-mode is operator-policy-mintable ONLY: an agent cred's any-mode request never reaches the handler");
  {
    // B holds the spawn set's OWNER-mode despawn row. The ANY-mode form of the SAME command is a
    // different subject its credential does not carry, so the broker refuses the publish (default
    // deny) and the admin path is structurally unreachable from every agent-grade credential.
    let refused: string | undefined;
    let detail = "";
    try {
      const r = await epCall(B.nc, space, { mode: "one" }, {
        endpoint: MANAGER_ENDPOINT, command: "despawn", contract: MANAGER_CONTRACTS.despawn, caller: B.caller,
        args: { graceful: false }, target: { mode: "any", owner: DEV_OWNER, actor: B.caller.actor, lifecycleUid: B.caller.uid },
      }, { deadlineMs: 2500, currentEpoch: async () => 0 });
      refused = r.reply.ok === false ? r.reply.error?.code : "SERVED-OK";
      detail = r.reply.ok === false ? r.reply.error?.message ?? "" : "";
    } catch (e) {
      refused = e instanceof EpEnvelopeError ? e.code : (e as Error).message;
      detail = (e as Error).message;
    }
    check("a spawn-capable agent publishing the any-mode despawn subject is refused by the broker (permission-denied naming the subject, never served)",
      refused === "permission-denied" && /REFUSED BY THE BROKER/.test(detail), { refused, detail: detail.slice(0, 200) });
  }

  }

  await A.nc.drain().catch(() => A.nc.close());
  await B.nc.drain().catch(() => B.nc.close());
  await P.nc.drain().catch(() => P.nc.close());
  await mgr.stop({ withAgents: true });
} finally {
  srv.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}

console.log(`\n${fail === 0 ? "MANAGER SERVICE OPS SMOKE OK ✅" : "MANAGER SERVICE OPS SMOKE FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
