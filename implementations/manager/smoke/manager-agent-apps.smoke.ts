/**
 * The Manager `agent-apps` command against a REAL Manager and JWT broker.
 *
 * The Manager's machine parent is an in-process channel pair joined to the daemon's real hop
 * (`attachManagerAgentApps`), with a stub host of the agreed `request(req, caller, signal)` and
 * `disconnect(caller)` shape. The stub records what it was handed, so the cells show which caller
 * and instance reach the host, never what the frame claimed.
 *
 *  S  surface: revision 59 declares `agent-apps` as untargeted `manager.agent-apps`; the fetched
 *     contract takes the agreed ops and refuses prefixed ops, extra keys, a bad app name, a code
 *     with a space.
 *  G  grant: an exact-instance manager-caller with `agent-apps` gets the list through the parent;
 *     the same view without the scope is broker-denied `permission-denied`/not-executed, never
 *     `not-found`; a credential pinned to another instance cannot publish to this one.
 *  P  parent: the host sees `{kind:"manager", caller:"<owner>.<actor>", instance:<the daemon's>}`;
 *     a frame for another owner is refused before the host; child exit aborts in-flight work and
 *     disconnects each requester the child used.
 *  N  no parent: a Manager the daemon did not start answers failed-precondition / not-executed.
 *  V  mixed versions: a browser caller holding [@58, @59] against a revision-58 surface gets
 *     `unsupported-version`/not-executed for `agent-apps`, never `not-found`.
 *  L  zero leak: a non-JWT sentinel code sent through `answer` never appears in a reply, an error,
 *     the Manager's output or the parent channel back to the Manager.
 *
 * Run: pnpm smoke:manager-agent-apps   (needs nats-server on PATH; boots its own broker)
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity, mintLifecycleUid,
  standaloneConnectOpts, DEV_OWNER, EpEnvelopeError, resolveService, invokeCommand,
  type EpCaller,
} from "@cotal-ai/core";
import * as browserControl from "@cotal-ai/core/browser-control";
import type { BrowserContractSet } from "@cotal-ai/core/browser-control";
import { authDir, saveSpaceAuth } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal, killAndAwaitExit, emitSentinel } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { MANAGER_ENDPOINT, managerShippedSurface, managerClusterArtifacts } from "../src/manager-service-contract.js";
import type { MachineParentChannel } from "../src/machine-agent-apps.js";
import type { ManagerAgentAppRequester } from "../../../bin/daemon/manager-agent-apps.js";

// Loaded, not imported, so a tree without the daemon hop or the version helper runs every cell and
// reports each one that cannot pass, instead of stopping at module resolution.
const hop = await import("../../../bin/daemon/manager-agent-apps.js").catch(() => undefined) as typeof import("../../../bin/daemon/manager-agent-apps.js") | undefined;
const newerRevisionDeclaring = (browserControl as Partial<typeof browserControl>).newerRevisionDeclaring;

const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const SENTINEL = "zq7-KITE-mango-41";
/** The scope token as Cloud grants it: the wire value is the contract, not a constant this tree exports. */
const AGENT_APPS = "agent-apps";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra === undefined ? "" : JSON.stringify(extra).replaceAll(SENTINEL, "<sentinel>")); }
};
const codeOf = async (p: Promise<unknown>) => {
  try {
    // A served refusal arrives as an error reply; a broker or caller refusal is thrown.
    const r = await p as { reply?: { ok?: boolean; error?: { code?: string; outcome?: string } } };
    return r?.reply?.ok === false ? `${r.reply.error?.code ?? ""}/${r.reply.error?.outcome ?? ""}` : "resolved";
  }
  catch (e) { return e instanceof EpEnvelopeError ? `${e.code}/${e.outcome ?? ""}` : `error: ${(e as Error).message}`; }
};

// ---- an in-process parent channel pair: the Manager's `process` and the daemon's ChildProcess ----
const manager = new EventEmitter() as EventEmitter & MachineParentChannel & { connected: boolean };
const child = new EventEmitter() as EventEmitter & { connected: boolean; send(m: unknown, cb?: (e: Error | null) => void): boolean };
const toParent: unknown[] = [];
const toChild: unknown[] = [];
manager.connected = true; child.connected = true;
manager.send = (m: unknown, cb?: (e: Error | null) => void) => { toParent.push(m); setImmediate(() => { child.emit("message", structuredClone(m)); cb?.(null); }); return true; };
child.send = (m: unknown, cb?: (e: Error | null) => void) => { toChild.push(m); setImmediate(() => { manager.emit("message", structuredClone(m)); cb?.(null); }); return true; };

const handed: { req: unknown; caller: ManagerAgentAppRequester; aborted: () => boolean }[] = [];
const released: ManagerAgentAppRequester[] = [];
let holdNext: ((value: unknown) => void) | undefined;
const host = {
  request(req: unknown, caller: ManagerAgentAppRequester, signal?: AbortSignal): Promise<unknown> {
    handed.push({ req, caller, aborted: () => signal?.aborted === true });
    if ((req as { op?: string }).op === "install") return new Promise((resolve) => { holdNext = resolve; });
    if ((req as { op?: string }).op === "answer") return Promise.resolve({ kind: "refusal", reason: { code: "not-found" } });
    return Promise.resolve({ kind: "list", apps: [{ name: "codex", title: "Codex", state: "installed", update: { state: "unknown" }, actions: [] }] });
  },
  disconnect(caller: ManagerAgentAppRequester) { released.push(caller); },
};

const space = `agentapps-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = join(dir, "ws");
const plainRoot = join(dir, "plain");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
mkdirSync(join(plainRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
saveSpaceAuth(authDir(plainRoot), auth);
const { writeFileSync } = await import("node:fs");
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

const hosted = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot, machineParent: manager, name: "hosted" });
const plain = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot: plainRoot, name: "plain" });
const connections: NatsConnection[] = [];
const currentEpoch = async () => 0;
const out: string[] = [];
const origLog = console.log, origErr = console.error;
const tap = (orig: typeof console.log) => (...a: unknown[]) => { out.push(a.map(String).join(" ")); orig(...a); };
console.log = tap(origLog); console.error = tap(origErr);

const view = async (instanceId: string, capabilities: string[]) => {
  const id = newIdentity();
  const uid = mintLifecycleUid();
  const caller: EpCaller = { owner: DEV_OWNER, actor: id.id, uid };
  const creds = await mintCreds(auth, id, "manager-caller", { lifecycleUid: uid, capabilities, managerInstanceId: instanceId });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  connections.push(nc);
  return { nc, caller, service: await resolveService(nc, space, MANAGER_ENDPOINT, caller, { instanceId, deadlineMs: 10_000 }) };
};

try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  await hosted.start();
  await plain.start();
  const hostedId = (hosted as unknown as { managerInstanceId: string }).managerInstanceId;
  const plainId = (plain as unknown as { managerInstanceId: string }).managerInstanceId;
  // The daemon's record: the instance it selected for this child, and the owner its host issued.
  // The daemon's record is the instance it selected; the owner comes from the child's own report of
  // the authority the host issued that instance.
  const handle = hop?.attachManagerAgentApps(child as unknown as ChildProcess, host, () => hostedId);
  child.on("message", (m) => { handle?.(m); });
  child.emit("message", { kind: "manager-owner", instanceId: plainId, owner: DEV_OWNER });
  check("H1 the daemon hop module is present", hop !== undefined);

  console.log("S. surface");
  const shipped = managerShippedSurface();
  const holder = await view(hostedId, [AGENT_APPS]);
  const cmd = holder.service.commands.get("agent-apps");
  check("S1 revision 59 declares agent-apps", shipped.revision === 59 && shipped.names.includes("agent-apps"), shipped.revision);
  check("S2 agent-apps is untargeted manager.agent-apps", cmd?.targeted === false && cmd.capability === "manager.agent-apps", cmd && { t: cmd.targeted, c: cmd.capability });
  const input = cmd?.contract.input ?? { validate: () => false };
  const ok = [{ op: "list" }, { op: "install", app: "codex" }, { op: "switch", app: "claude" }, { op: "operation", operationId: "abc_1", after: 3 }, { op: "cancel", operationId: "abc" }, { op: "answer", operationId: "abc", code: SENTINEL }];
  check("S3 the fetched contract takes every agreed request", ok.every((v) => input.validate(v)), ok.filter((v) => !input.validate(v)));
  const bad = [{ op: "agent-app-install", app: "codex" }, { op: "install", name: "codex" }, { op: "install", app: "codex", command: "x" }, { op: "install", app: "../codex" }, { op: "list", app: "codex" }, { op: "answer", operationId: "abc", code: "a b" }, { op: "operation", operationId: "abc", after: -1 }, { op: "install" }];
  check("S4 the fetched contract refuses prefixed ops, extra keys, bad names and a spaced code", bad.every((v) => !input.validate(v)), bad.filter((v) => input.validate(v)));

  console.log("G. grant");
  const unowned = await codeOf(invokeCommand(holder.nc, space, holder.service, "agent-apps", { op: "list" }, { currentEpoch }));
  check("G0 before the selected instance's owner is known, nothing reaches the host", unowned.startsWith("unavailable") && handed.length === 0, unowned);
  child.emit("message", { kind: "manager-owner", instanceId: hostedId, owner: DEV_OWNER });
  const listed = await invokeCommand(holder.nc, space, holder.service, "agent-apps", { op: "list" }, { currentEpoch }).catch((e: unknown) => ({ reply: { ok: false, error: String(e) } as { ok: boolean; data?: unknown; error?: string } }));
  const last = handed.at(-1);
  check("G1 an exact-instance holder lists through the parent", listed.reply.ok === true && (listed.reply.data as { kind?: string }).kind === "list", listed.reply);
  check("G2 the host sees the daemon's instance and the authenticated caller", last?.caller.kind === "manager" && last.caller.instance === hostedId && last.caller.caller === `${DEV_OWNER}.${holder.caller.actor}`, last?.caller);
  const denied = await view(hostedId, ["spawn", "run", "admin"]);
  const before = handed.length;
  const deniedCode = await codeOf(invokeCommand(denied.nc, space, denied.service, "agent-apps", { op: "list" }, { currentEpoch }));
  check("G3 without agent-apps the broker denies before execution, never not-found", deniedCode === "permission-denied/not-executed" && handed.length === before, deniedCode);
  const other = await view(plainId, [AGENT_APPS]);
  const crossCode = await codeOf(invokeCommand(other.nc, space, { ...other.service, pinnedInstanceId: hostedId, responder: { ...other.service.responder, instanceId: hostedId } }, "agent-apps", { op: "list" }, { currentEpoch }));
  check("G4 a view pinned to another instance cannot reach this one", crossCode.startsWith("permission-denied") && handed.length === before, crossCode);

  console.log("N. no parent");
  const plainCode = await codeOf(invokeCommand(other.nc, space, other.service, "agent-apps", { op: "list" }, { currentEpoch }));
  check("N1 a Manager the daemon did not start refuses failed-precondition / not-executed", plainCode === "failed-precondition/not-executed" && handed.length === before, plainCode);

  console.log("P. parent");
  child.emit("message", { kind: "machine-agent-apps", attemptId: "forged-1", caller: { owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: "web" }, request: { op: "list" } });
  await wait(20);
  const forged = toChild.find((m) => (m as { attemptId?: string }).attemptId === "forged-1") as { ok?: boolean } | undefined;
  check("P1 a frame for another owner is refused before the host", forged?.ok === false && handed.length === before, forged);
  child.emit("message", { kind: "machine-agent-apps", attemptId: "forged-2", caller: { owner: DEV_OWNER, actor: "web" }, request: { op: "agent-app-install", name: "codex" } });
  await wait(20);
  check("P2 a request outside the host vocabulary is refused before the host", (toChild.find((m) => (m as { attemptId?: string }).attemptId === "forged-2") as { ok?: boolean })?.ok === false && handed.length === before);

  console.log("L. zero leak");
  const answered = await invokeCommand(holder.nc, space, holder.service, "agent-apps", { op: "answer", operationId: "missing", code: SENTINEL }, { currentEpoch }).catch((e: unknown) => ({ reply: { ok: false, error: e instanceof Error ? e.message : String(e) } as { ok: boolean; data?: unknown; error?: string } }));
  check("L1 an answer for a missing operation is a refusal", (answered.reply.data as { kind?: string } | undefined)?.kind === "refusal", answered.reply);
  check("L2 the sentinel is in no reply back to the Manager or caller", !JSON.stringify(toChild).includes(SENTINEL) && !JSON.stringify(answered.reply).includes(SENTINEL));
  check("L3 the sentinel is in no Manager or daemon output", !out.some((line) => line.includes(SENTINEL)));
  const badAnswer = await codeOf(invokeCommand(holder.nc, space, holder.service, "agent-apps", { op: "answer", operationId: "x", code: `${SENTINEL} ` }, { currentEpoch }));
  check("L4 a malformed code is refused at the contract without echoing it", badAnswer.startsWith("bad-request") && !badAnswer.includes(SENTINEL), badAnswer);

  console.log("P. child exit");
  const installing = invokeCommand(holder.nc, space, holder.service, "agent-apps", { op: "install", app: "codex" }, { currentEpoch, deadlineMs: 5_000 }).catch((e) => e);
  for (let i = 0; i < 50 && !holdNext; i++) await wait(20);
  const inflight = holdNext ? handed.at(-1) : undefined;
  child.connected = false;
  child.emit("disconnect");
  check("P3 child loss aborts the in-flight request's signal", inflight?.aborted() === true);
  check("P4 child loss disconnects each requester the child used", released.some((r) => r.caller === `${DEV_OWNER}.${holder.caller.actor}` && r.instance === hostedId), released);
  holdNext?.({ kind: "operation" });
  await installing;

  console.log("V. mixed versions");
  const current = managerClusterArtifacts();
  const docOf = (revision: number, drop?: string): BrowserContractSet["clusters"][string] => ({ urn: current.document.urn, revision, commands: current.document.commands.filter((c) => c.name !== drop) as never });
  const contracts: BrowserContractSet = { validators: {}, clusters: { "sha256:old": docOf(58, "agent-apps"), [current.closureDigest]: docOf(59) } };
  const gap = newerRevisionDeclaring?.({ clusters: [{ digest: "sha256:old" }] }, contracts, "agent-apps");
  check("V1 a revision-58 surface with [@58, @59] bundled names the gap", gap?.served === 58 && gap.declared === 59, gap);
  check("V2 a revision-59 surface has no gap", newerRevisionDeclaring !== undefined && newerRevisionDeclaring({ clusters: [{ digest: current.closureDigest }] }, contracts, "agent-apps") === undefined);
} finally {
  console.log = origLog; console.error = origErr;
  try { await hosted.stop({ withAgents: true }); } catch {}
  try { await plain.stop({ withAgents: true }); } catch {}
  for (const nc of connections) await nc.close().catch(() => {});
  await killAndAwaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

const EXPECTED = 21;
check("every declared agent-apps cell ran", pass + fail === EXPECTED, { ran: pass + fail, expected: EXPECTED });
console.log(`\n${fail === 0 ? "MANAGER AGENT-APPS SMOKE OK" : "MANAGER AGENT-APPS SMOKE FAILED"}  (${pass} passed, ${fail} failed)`);
emitSentinel({ passed: pass, failed: fail });
process.exit(fail === 0 ? 0 : 1);
