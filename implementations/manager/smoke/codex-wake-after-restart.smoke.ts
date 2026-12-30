/**
 * A sleeping Codex seat woken by a Manager that restarted while it slept reopens its own conversation
 * by its thread id, and a conversation Codex cannot reopen leaves the seat asleep.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager on its pty runtime and the
 * real Codex connector, whose host drives the fake app-server (extensions/connector-codex/smoke/
 * fake-codex.mjs) found by name on PATH. The fake journals the JSON-RPC it receives, so the suite reads
 * whether a launch sent thread/resume or thread/start. A restart is a second Manager on the same
 * workspace after the first stops; the recovered sleeper holds the digest its sleep recorded and no
 * path, as any restarted Manager's does.
 *
 *   Cell 1: the same Manager sleeps and wakes the seat (unchanged path).
 *   Cell 2: after a restart the wake resumes the recorded thread and reports the same conversation.
 *   Cell 3: after a restart, with the rollout gone, the wake refuses, sends no thread/start and the
 *           seat stays asleep with its message kept.
 *   Cells 8 and 9: under the same Manager, with the seat's private Codex folder gone, or only its
 *           conversation file, the wake is refused before anything starts and says why. With the
 *           folder or the file back it resumes the same thread.
 *   Cells 4 and 5: a seat whose permission write got no answer is held: no replacement and no work.
 *   Cells 6 and 7: a held seat whose host is killed is kept, and does no work until it is woken. The
 *           wake resumes the thread without sending the unanswered write again. It works only when the
 *           approval policy Codex then reports is one the launch allows, and is refused otherwise.
 *
 * Fixed labels only: no path, id or raw reply is printed.
 *
 * Run: pnpm smoke:manager-codex-wake-after-restart
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { AGENT_ENDPOINT, CotalEndpoint, createSpaceAuth, DEV_OWNER, dmDurable, dmStream, EpEnvelopeError, lifecycleBlockedFrom, mintCreds, mintLifecycleUid, newIdentity, parsePrincipalKey, provisionAgent, setupSpaceStreams, type AgentHandle, type ControlReply, type EndpointReply, type EpPrincipal, type Runtime, type SpaceAuth } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-codex/dist/index.js";
import { readSeatRecord } from "../src/resume.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the restart cells read the Codex seat on the Linux pty runtime");

const repo = resolve(import.meta.dirname, "../../..");
const holdOnly = process.env.COTAL_PERMISSION_HOLD_ONLY === "1";
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-wake-")));
const home = join(root, "home"), bin = join(root, "bin"), log = join(root, "fake-codex.jsonl");
for (const dir of [home, bin, join(home, ".codex"), join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fake-smoke-token" } }));
const fake = join(repo, "extensions", "connector-codex", "smoke", "fake-codex.mjs");
// A harmless word the stand-in appends to its missing-thread refusal; the wake reply must not carry it.
const SENTINEL = "SENTINEL_HOST_OUTPUT_7f3a";
writeFileSync(join(bin, "codex"), `#!/bin/sh\nFAKE_CODEX_LOG="${log}" FAKE_CODEX_ROLLOUT=1 FAKE_CODEX_SLEEP_TEST=1 FAKE_CODEX_RESUME_MISS_NOTE=${SENTINEL} exec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(join(bin, "codex"), 0o700);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];
Object.assign(process.env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(root, "cotal-home"), COTAL_CODEX_TUI: "0", PATH: [bin, process.env.PATH ?? ""].join(delimiter) });

let passed = 0, failed = 0, notReached = 0;
const check = (label: string, condition: boolean): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}`);
  if (condition) passed++; else failed++;
};
const observed = (label: string, condition: boolean | undefined, facts: Record<string, boolean | number | string>): boolean | undefined => {
  if (condition === undefined) { console.log(`NOT REACHED ${label}`); notReached++; return undefined; }
  check(`${label} ${JSON.stringify(facts)}`, condition);
  return condition;
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(probe: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (probe()) return true;
  return probe();
}

type Row = { ev: string; pid?: number; argv?: string[]; method?: string; params?: { threadId?: string; approvalPolicy?: string; input?: Array<{ text?: string }> } };
const rows = (): Row[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row) : [];
/** Every app-server the host started to serve a seat (argv carries `--listen`), in order, with the
 *  methods it received. A catalog or skills probe is a stdio app-server and is not counted. */
function starts(): Array<{ pid: number; recv: Row[] }> {
  const out: Array<{ pid: number; recv: Row[] }> = [];
  let current: { pid: number; recv: Row[] } | undefined;
  for (const row of rows()) {
    if (row.ev === "argv") {
      current = row.pid !== undefined && row.argv?.includes("--listen") ? { pid: row.pid, recv: [] } : undefined;
      if (current) out.push(current);
    } else if (row.ev === "recv") current?.recv.push(row);
  }
  return out;
}
/** The starts that opened a thread. */
const received = () => starts().filter((launch) => opened(launch) !== undefined);
function opened(launch: { recv: Row[] } | undefined): Row | undefined {
  return launch?.recv.find((r) => r.method === "thread/start" || r.method === "thread/resume");
}
/** Turns a launch received that carry `marker`, with the thread each named. */
const markedTurns = (launch: { recv: Row[] } | undefined, marker: string) => (launch?.recv ?? [])
  .filter((r) => (r.method === "turn/start" || r.method === "turn/steer") && (r.params?.input ?? []).some((i) => i.text?.includes(marker)))
  .map((r) => r.params?.threadId);

type Mesh = { space: string; servers: string; auth: SpaceAuth; peer: CotalEndpoint; caller: CotalEndpoint; close: () => Promise<void> };
async function openMesh(): Promise<Mesh> {
  const space = `codex-wake-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  saveSpaceAuth(authDir(root), auth);
  const closers: Array<() => Promise<unknown>> = [() => broker.stop()];
  const close = async () => { for (const step of closers) await step().catch(() => {}); };
  try {
    await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
    closers.unshift(() => delivery.stop());
    const provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
    provisioner.on("error", () => {});
    await provisioner.start();
    closers.unshift(() => provisioner.stop());
    const peerId = newIdentity(), peerUid = mintLifecycleUid();
    const creds = await provisionAgent(provisioner, auth, peerId, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid });
    const peer = new CotalEndpoint({ space, servers: broker.servers, creds, lifecycleUid: peerUid, card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false });
    peer.on("error", () => {});
    await peer.start();
    closers.unshift(() => peer.stop());
    const callerId = newIdentity(), callerUid = mintLifecycleUid();
    const caller = new CotalEndpoint({
      space, servers: broker.servers, creds: await mintCreds(auth, callerId, "agent-caller", { lifecycleUid: callerUid }), lifecycleUid: callerUid,
      card: { id: callerId.id, name: "owner", kind: "endpoint" }, channels: [], consume: false,
      registerPresence: false, watchPresence: false, watchChannels: false,
    });
    caller.on("error", () => {});
    await caller.start();
    closers.unshift(() => caller.stop());
    return { space, servers: broker.servers, auth, peer, caller, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Messages the broker still holds for the sleeping seat's own lifecycle durable, or those of them that
 *  were handed out and not acknowledged. */
async function keptForSeat(mesh: Mesh, seat: string, of: "all" | "taken" = "all"): Promise<number> {
  const identity = readSeatRecord(root, mesh.space, seat)?.agent.identity;
  if (!identity) return 0;
  const [owner, actor] = identity.mode === "user" ? [identity.owner, identity.actor] : [DEV_OWNER, identity.id];
  const id = newIdentity();
  const nc = await connect({ servers: mesh.servers, authenticator: credsAuthenticator(new TextEncoder().encode(await mintCreds(mesh.auth, id, "provisioner"))), inboxPrefix: `_INBOX_${id.id}`, maxReconnectAttempts: 0 });
  try {
    const info = await (await jetstreamManager(nc)).consumers.info(dmStream(mesh.space), dmDurable(owner, actor, identity.lifecycleUid));
    return info.num_ack_pending + (of === "all" ? info.num_pending : 0);
  } finally {
    await nc.drain().catch(() => {});
  }
}

/** Run `fn` while collecting what this process (the Manager) writes to stderr; console.error writes
 *  through process.stderr.write. The text is returned for a boolean check and never printed. */
async function withStderr<T>(fn: () => Promise<T>): Promise<{ value: T; written: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let written = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return (original as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    return { value: await fn(), written };
  } finally {
    process.stderr.write = original;
  }
}

const rosterRow = (mesh: Mesh, seat: string) => mesh.peer.getRoster().find((p) => p.card.name === seat);
const newManager = (mesh: Mesh) => new Manager({ space: mesh.space, servers: mesh.servers, runtime: "pty", workspaceRoot: root });
const privateManager = (manager: Manager) => manager as unknown as {
  runtime: Runtime;
  agents: Map<string, { handle: AgentHandle }>;
  opStop(args: Record<string, unknown>, caller: string, admin: boolean): Promise<ControlReply>;
};
const enableTestSupervise = (manager: Manager): void => {
  const internals = privateManager(manager);
  const base = internals.runtime;
  // The stock PTY reports only host exit. This adapter lets the real supervision path treat that
  // signal as work closure for this control; it is not evidence that native PTY observes work closure.
  const runtime = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "supportsWorkClosure") return true;
      if (prop === "spawn") return (...args: Parameters<Runtime["spawn"]>): AgentHandle => {
        const handle = target.spawn(...args);
        return { ...handle, waitForWorkExit: () => handle.waitForExit!() };
      };
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  Object.defineProperty(internals, "runtime", { configurable: true, writable: true, value: runtime });
};

const permissionUpdates = (value: string): Row[] => starts().flatMap((launch) => launch.recv)
  .filter((row) => row.method === "thread/settings/update" && row.params?.approvalPolicy === value);
const thrownCode = (error: unknown): string => error instanceof EpEnvelopeError
  ? `${error.code}/${error.outcome ?? "-"}`
  : `threw:${error instanceof Error && error.name ? error.name : typeof error}`;
const commandPrincipal = (row: NonNullable<ReturnType<typeof rosterRow>>): EpPrincipal | undefined => {
  const principal = parsePrincipalKey(row.card.id) ?? { owner: DEV_OWNER, actor: row.card.id };
  return row.lifecycleUid && row.runtime ? { ...principal, uid: row.lifecycleUid, runtimeId: row.runtime.id } : undefined;
};

async function endpointReady(mesh: Mesh, seat: string): Promise<{ ready: boolean; code: string }> {
  const row = rosterRow(mesh, seat);
  const principal = row ? commandPrincipal(row) : undefined;
  if (!principal) return { ready: false, code: "unaddressable" };
  let code = "not-reached";
  for (const end = Date.now() + 20_000; Date.now() < end; await wait(50)) {
    try {
      const read = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "options", authority: "owner", args: {}, deadlineMs: 5_000 });
      code = read.ok ? "ok" : `${read.error.code}/${read.error.outcome ?? "-"}`;
      if (read.ok) return { ready: true, code };
      if (code !== "unavailable/not-executed") return { ready: false, code };
    } catch (error) {
      code = thrownCode(error);
      if (code !== "unavailable/not-executed") return { ready: false, code };
    }
  }
  return { ready: false, code };
}

async function permissionCommand(mesh: Mesh, seat: string, value: string): Promise<string> {
  const row = rosterRow(mesh, seat);
  const principal = row ? commandPrincipal(row) : undefined;
  if (!principal) return "unaddressable";
  let queued: EndpointReply;
  try {
    queued = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "command", authority: "owner",
      args: { target: "command", name: "permissions", args: `approval-policy ${value}` }, deadlineMs: 15_000 });
  } catch (error) { return `command:${thrownCode(error)}`; }
  const id = queued?.ok ? (queued.data as { id?: unknown }).id : undefined;
  if (typeof id !== "string") return queued?.ok ? "no-id" : `${queued?.error.code ?? "threw"}`;
  for (const end = Date.now() + 20_000; Date.now() < end; await wait(50)) {
    let read: EndpointReply;
    try {
      read = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "command-state", authority: "owner", args: { id }, deadlineMs: 15_000 });
    } catch (error) { return `state:${thrownCode(error)}`; }
    if (!read.ok) return `${read.error.code}/${read.error.outcome ?? "-"}`;
    const state = read.data as { state: { kind: string; code?: string } };
    if (state.state.kind !== "queued" && state.state.kind !== "taken") return state.state.code ? `${state.state.kind}/${state.state.code}` : state.state.kind;
  }
  return "timeout";
}

/** Spawn the seat, run one marked turn, and put it to sleep once its own refusal clears. */
async function sleptSeat(manager: Manager, mesh: Mesh, seat: string): Promise<{ sessionId: string; lifecycleUid: string } | undefined> {
  writeFileSync(join(root, ".cotal", "agents", `${seat}.md`), `---\nname: ${seat}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nA Codex seat.\n`);
  const spawned = await manager.startAgent({ name: seat, agent: "codex", events: false });
  if (!spawned.ok || !(await until(() => rosterRow(mesh, seat)?.status === "idle", 40_000))) return undefined;
  await mesh.peer.unicastAttributed(rosterRow(mesh, seat)!.card.id, `TURN_BEFORE_SLEEP_${seat}`);
  await until(() => markedTurns(received().at(-1), `TURN_BEFORE_SLEEP_${seat}`).length > 0, 20_000);
  for (const end = Date.now() + 30_000; Date.now() < end; await wait(250)) {
    const slept = await manager.sleep(seat);
    if (slept.ok) return slept.data as { sessionId: string; lifecycleUid: string };
    if (slept.code !== "LIFECYCLE_BLOCKED") return undefined;
  }
  return undefined;
}

/** The seat's rollout files under its own Codex home in the workspace. */
function rollouts(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) found.push(path);
    }
  };
  walk(join(root, ".cotal", "codex"));
  return found;
}

/** What the hosts this Manager starts write to their terminals, read for fixed phrases only. */
function hostOutput(manager: Manager): () => string {
  const internals = privateManager(manager), base = internals.runtime;
  let written = "";
  const runtime = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "spawn") return (...args: Parameters<Runtime["spawn"]>): AgentHandle => {
        const handle = target.spawn(...args);
        handle.attach().onData((chunk) => { written += Buffer.from(chunk).toString("utf8"); });
        return handle;
      };
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  Object.defineProperty(internals, "runtime", { configurable: true, writable: true, value: runtime });
  return () => written;
}

async function cellSameManager(mesh: Mesh): Promise<void> {
  const seat = "codex-same";
  const manager = newManager(mesh);
  try {
    await manager.start();
    const slept = await sleptSeat(manager, mesh, seat);
    check("cell 1: the seat sleeps under the Manager that started it", slept !== undefined);
    if (!slept) return;
    const before = received().length;
    const woke = await manager.wake(seat);
    const data = woke.data as { sessionId?: string; conversation?: string } | undefined;
    check("cell 1: the same Manager wakes it into the same conversation", woke.ok === true && data?.conversation === "same" && data.sessionId === slept.sessionId);
    check("cell 1: the relaunch resumes the recorded thread", opened(received()[before])?.method === "thread/resume" && opened(received()[before])?.params?.threadId === slept.sessionId);
  } finally {
    await manager.stop({ withAgents: true }).catch(() => {});
  }
}

async function cellConversationGone(mesh: Mesh, what: "folder" | "file"): Promise<void> {
  const cell = what === "folder" ? "cell 8" : "cell 9", seat = `codex-${what}-gone`, aside = join(root, `codex-${what}-aside`);
  const manager = newManager(mesh);
  try {
    await manager.start();
    const slept = await sleptSeat(manager, mesh, seat);
    check(`${cell}: the seat sleeps under the Manager that started it`, slept !== undefined);
    if (!slept) return;
    const record = readSeatRecord(root, mesh.space, seat);
    const gone = what === "folder" ? join(root, ".cotal", "codex") : record?.state === "asleep" ? record.sleep?.sessionFile : undefined;
    check(`${cell}: the ${what} is there while the seat sleeps`, typeof gone === "string" && existsSync(gone));
    if (typeof gone !== "string") return;
    renameSync(gone, aside);
    const before = received().length;
    const refused = await manager.wake(seat);
    await wait(2_000);
    check(`${cell}: the wake is refused as not started`, refused.ok === false && refused.outcome === "not-executed");
    check(`${cell}: the refusal says that the file is missing and what to do, without its path or id`,
      /its saved conversation file is missing from its private Codex folder; put the file back and wake it again, or remove the agent and start a new one$/.test(refused.error ?? "")
      && !(refused.error ?? "").includes(root) && !(refused.error ?? "").includes(slept.sessionId));
    check(`${cell}: no Codex started and nothing was put in its place`, received().length === before && !existsSync(gone));
    check(`${cell}: the seat record still describes it asleep`, readSeatRecord(root, mesh.space, seat)?.state === "asleep");
    rmSync(gone, { recursive: true, force: true });
    renameSync(aside, gone);
    const woke = await manager.wake(seat);
    const data = woke.data as { sessionId?: string; conversation?: string } | undefined;
    check(`${cell}: with the ${what} back it wakes into the same conversation`, woke.ok === true && data?.conversation === "same" && data.sessionId === slept.sessionId
      && opened(received().at(-1))?.method === "thread/resume" && opened(received().at(-1))?.params?.threadId === slept.sessionId);
  } finally {
    await manager.stop({ withAgents: true }).catch(() => {});
  }
}

async function cellRestart(mesh: Mesh, removeRollout: boolean): Promise<void> {
  const cell = removeRollout ? "cell 3" : "cell 2", seat = removeRollout ? "codex-gone" : "codex-kept";
  const first = newManager(mesh);
  let second: Manager | undefined;
  try {
    await first.start();
    const slept = await sleptSeat(first, mesh, seat);
    check(`${cell}: the seat sleeps under the first Manager`, slept !== undefined);
    if (!slept) return;
    await mesh.peer.unicastAttributed(rosterRow(mesh, seat)!.card.id, `MESSAGE_WHILE_ASLEEP_${seat}`);
    await first.stop();
    const record = readSeatRecord(root, mesh.space, seat);
    check(`${cell}: the sleep record holds a digest and the sleeper survives the stop`, record?.version === "cotal-seat-record/v2" && record.state === "asleep" && record.sleep?.sessionDigest !== undefined);
    if (removeRollout) for (const path of rollouts()) if (path.includes(slept.sessionId)) rmSync(path);
    second = newManager(mesh);
    await second.start();
    const before = received().length, startsBefore = starts().length;
    const { value: woke, written: managerStderr } = await withStderr(async () => {
      const reply = await second!.wake(seat);
      await wait(2_000);
      return reply;
    });
    const launches = received().slice(before), startsAfter = starts().slice(startsBefore);
    const methods = launches.flatMap((l) => l.recv.map((r) => r.method));
    if (!removeRollout) {
      const data = woke.data as { sessionId?: string; lifecycleUid?: string; conversation?: string } | undefined;
      check(`${cell}: the restarted Manager wakes it into the same conversation and lifecycle`, woke.ok === true && data?.conversation === "same" && data.sessionId === slept.sessionId && data.lifecycleUid === slept.lifecycleUid);
      check(`${cell}: the relaunch resumes the recorded thread and starts none`, opened(launches[0])?.method === "thread/resume" && opened(launches[0])?.params?.threadId === slept.sessionId && !methods.includes("thread/start"));
      // Read from the stand-in's journal of what it received, by thread id: its rollout records no input.
      const delivered = () => { const t = markedTurns(received()[before], `MESSAGE_WHILE_ASLEEP_${seat}`); return t.length === 1 && t[0] === slept.sessionId; };
      check(`${cell}: the message sent while asleep is sent to the resumed thread as input`, await until(delivered, 20_000));
      const preSleep = received().slice(0, before).flatMap((l) => markedTurns(l, `TURN_BEFORE_SLEEP_${seat}`));
      check(`${cell}: the pre-sleep turn was sent to the thread the relaunch resumed, and only before the sleep`,
        preSleep.length === 1 && preSleep[0] === slept.sessionId && markedTurns(received()[before], `TURN_BEFORE_SLEEP_${seat}`).length === 0);
    } else {
      check(`${cell}: the wake refuses with the process exited and the seat kept asleep`, woke.ok === false && woke.code === "OPERATION_FAILED" && /stays asleep$/.test(woke.error ?? ""));
      const sent = startsAfter.flatMap((l) => l.recv.filter((r) => r.method === "thread/start" || r.method === "thread/resume"));
      check(`${cell}: exactly one app-server started after the restart`, startsAfter.length === 1);
      check(`${cell}: it attempted one thread/resume of the recorded id and no thread/start`,
        sent.length === 1 && sent[0]!.method === "thread/resume" && sent[0]!.params?.threadId === slept.sessionId);
      check(`${cell}: the wake reply carries none of the host's output`, !(woke.error ?? "").includes(SENTINEL) && !JSON.stringify(woke).includes(SENTINEL));
      check(`${cell}: the Manager's stderr carries none of the host's output`, !managerStderr.includes(SENTINEL));
      check(`${cell}: the seat record still describes it asleep`, readSeatRecord(root, mesh.space, seat)?.state === "asleep");
      check(`${cell}: peers still read the seat as asleep`, await until(() => rosterRow(mesh, seat)?.status === "asleep", 10_000));
      check(`${cell}: the message sent while asleep is still kept for the seat`, (await keptForSeat(mesh, seat)) >= 1);
    }
  } finally {
    await second?.stop({ withAgents: true }).catch(() => {});
    await first.stop({ withAgents: true }).catch(() => {});
  }
}

async function cellPermissionHold(mesh: Mesh, supervised: boolean): Promise<void> {
  const label = supervised ? "cell 5 supervise through the work-closure adapter" : "cell 4 continuation";
  const seat = supervised ? "codex-held-supervised" : "codex-held-continuation";
  const manager = newManager(mesh);
  try {
    if (supervised) enableTestSupervise(manager);
    await manager.start();
    writeFileSync(join(root, ".cotal", "agents", `${seat}.md`), `---\nname: ${seat}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nA held Codex seat.\n`);
    const started = await manager.startAgent({ name: seat, agent: "codex", events: false,
      fixedOptions: { "approval-policy": ["never", "on-request"] },
      ...(supervised ? { supervise: { restarts: 1, windowMs: 60_000 } } : {}) });
    const idle = started.ok && await until(() => rosterRow(mesh, seat)?.status === "idle", 40_000);
    const reachedIdle = observed(`${label}: seat started and went idle`, started.ok && idle,
      { startOk: started.ok, idle });
    const readiness = reachedIdle === true ? await endpointReady(mesh, seat) : undefined;
    const endpointObserved = observed(`${label}: agent endpoint became read-ready`, reachedIdle === true ? readiness?.ready : undefined,
      { ready: readiness?.ready ?? false, code: readiness?.code ?? "not-reached" });
    const row = rosterRow(mesh, seat);
    const beforeRuntime = row?.runtime?.id;
    const beforeHandle = privateManager(manager).agents.get(seat)?.handle;
    const beforePid = beforeHandle?.pid;
    const beforeChildren = starts().length;
    const beforePermissionUpdates = permissionUpdates("on-request").length;
    writeFileSync(`${log}.die-permission-after-bound`, "");
    const permission = endpointObserved === true ? await permissionCommand(mesh, seat, "on-request") : undefined;
    const commandAcknowledged = observed(`${label}: permission command was acknowledged`, endpointObserved === true ? permission === "unknown/internal" : undefined,
      { code: permission ?? "not-reached" });
    const held = commandAcknowledged === true && await until(() => rosterRow(mesh, seat)?.condition?.source === "permission-write-unresolved", 25_000);
    const heldRow = rosterRow(mesh, seat);
    const marker = `HELD_${seat}`;
    if (heldRow) await mesh.peer.unicastAttributed(heldRow.card.id, marker);
    await wait(1_000);
    const currentHandle = privateManager(manager).agents.get(seat)?.handle;
    const currentRow = rosterRow(mesh, seat);
    const sameRuntime = beforeRuntime !== undefined && currentRow?.runtime?.id === beforeRuntime;
    const sameHost = beforePid !== undefined && currentHandle === beforeHandle && currentHandle?.status() === "running" && currentHandle.pid === beforePid;
    const childStarts = starts().length - beforeChildren;
    const permissionWrites = permissionUpdates("on-request").length - beforePermissionUpdates;
    const workStarted = received().some((launch) => markedTurns(launch, marker).length > 0);
    const heldObserved = observed(`${label}: recovery-required hold was observed`, commandAcknowledged === true ? held : undefined, { held });
    const runtimeHeld = observed(`${label}: held presence kept the same runtime`, heldObserved === true ? sameRuntime : undefined,
      { runtimeDefined: beforeRuntime !== undefined, sameRuntime });
    const hostHeld = observed(`${label}: Manager kept the same live host`, runtimeHeld === true ? sameHost : undefined,
      { childPresent: currentHandle !== undefined, pidDefined: beforePid !== undefined, sameHost });
    const noReplacement = observed(`${label}: hold started no replacement child or replay`, hostHeld === true
      ? childStarts === 0 && permissionWrites === 1 : undefined,
      { childStarts, permissionUpdates: permissionWrites, replays: Math.max(0, permissionWrites - 1) });
    const noWork = observed(`${label}: attempted turn started no work`, noReplacement === true ? !workStarted : undefined,
      { workStarted });
    const stopped = noWork === true ? await privateManager(manager).opStop({ name: seat, graceful: true }, "operator", true) : undefined;
    const stopAccepted = observed(`${label}: deliberate stop was accepted`, stopped === undefined ? undefined : stopped.ok,
      { stopOk: stopped?.ok ?? false, code: stopped?.code ?? (stopped?.ok ? "ok" : "none") });
    let restart: Awaited<ReturnType<Manager["startAgent"]>> | undefined;
    let exitProved = false, slotRemoved = false, restartTries = 0;
    let firstCode = "none", firstBlockedOp = "none", firstRemedy = "none", retirementRefusals = 0;
    if (stopAccepted === true) {
      exitProved = beforeHandle?.waitForExit ? await Promise.race([
        beforeHandle.waitForExit().then(() => true, () => false),
        wait(40_000).then(() => false),
      ]) : false;
      slotRemoved = exitProved && await until(() => !privateManager(manager).agents.has(seat), 40_000);
      if (slotRemoved) for (const end = Date.now() + 40_000; Date.now() < end; await wait(100)) {
        restartTries++;
        restart = await manager.startAgent({ name: seat, agent: "codex", events: false,
          fixedOptions: { "approval-policy": ["never", "on-request"] },
          ...(supervised ? { supervise: { restarts: 1, windowMs: 60_000 } } : {}) });
        const blocked = lifecycleBlockedFrom(restart);
        if (!restart.ok) {
          if (firstCode === "none") {
            firstCode = restart.code ?? "no-code";
            firstBlockedOp = blocked?.blockedOp ?? "none";
            firstRemedy = blocked?.remedy ?? "none";
          }
          if (blocked?.blockedOp === "retirement" && blocked.remedy === "retry") retirementRefusals++;
        }
        if (restart.ok || blocked?.blockedOp !== "retirement" || blocked.remedy !== "retry") break;
      }
    }
    const receiptUid = restart?.ok === true ? (restart.data as { lifecycleUid?: unknown } | undefined)?.lifecycleUid : undefined;
    const relaunched = typeof receiptUid === "string" && await until(() => mesh.peer.getRoster().some((row) => {
      const runtimeId = row.runtime?.id;
      return row.card.name === seat && row.lifecycleUid === receiptUid && row.status === "idle"
        && beforeRuntime !== undefined && runtimeId !== undefined && runtimeId !== beforeRuntime;
    }), 40_000);
    const freshRow = mesh.peer.getRoster().find((row) => row.card.name === seat && row.lifecycleUid === receiptUid
      && row.status === "idle" && beforeRuntime !== undefined && row.runtime?.id !== undefined && row.runtime.id !== beforeRuntime);
    const namedRows = mesh.peer.getRoster().filter((row) => row.card.name === seat);
    const statuses = [...new Set(namedRows.map((row) => row.status))].sort();
    const runtimeIds = new Set(namedRows.flatMap((row) => row.runtime?.id ? [row.runtime.id] : []));
    const hasChangedRuntime = beforeRuntime !== undefined && [...runtimeIds].some((runtimeId) => runtimeId !== beforeRuntime);
    const freshMarker = `FRESH_${seat}`;
    if (relaunched && freshRow) await mesh.peer.unicastAttributed(freshRow.card.id, freshMarker);
    const worked = relaunched && await until(() => received().some((launch) => markedTurns(launch, freshMarker).length === 1), 20_000);
    const freshRuntime = freshRow?.runtime?.id;
    const restartBlocked = restart ? lifecycleBlockedFrom(restart) : undefined;
    const relaunchedObserved = observed(`${label}: relaunch came up on a changed runtime`, stopAccepted === true ? relaunched : undefined,
      { restartOk: restart?.ok ?? false, code: restart === undefined ? "not-reached" : restart.code ?? (restart.ok ? "ok" : "no-code"),
        blockedOp: restartBlocked?.blockedOp ?? "none", remedy: restartBlocked?.remedy ?? "none", restartTries,
        firstCode, firstBlockedOp, firstRemedy, retirementRefusals,
        exitProved, slotRemoved, rows: namedRows.length, statuses: statuses.join(","), runtimes: runtimeIds.size,
        hasChangedRuntime, receiptUid: typeof receiptUid === "string", runtimeDefined: freshRuntime !== undefined,
        runtimeChanged: beforeRuntime !== undefined && freshRuntime !== undefined && freshRuntime !== beforeRuntime });
    observed(`${label}: relaunched runtime ran a fresh turn`, relaunchedObserved === true ? worked : undefined,
      { freshWork: worked });
  } finally {
    await manager.stop({ withAgents: true }).catch(() => {});
  }
}

/** A held seat's host is killed. The hold itself lives in that host, so the kept seat must do no work
 *  until a wake, and the wake must read the thread's permission from Codex before its first turn. */
async function cellHeldThenKept(mesh: Mesh, reported: "never" | "untrusted"): Promise<void> {
  const allowed = reported === "never", label = allowed ? "cell 6" : "cell 7", seat = allowed ? "codex-held-woken" : "codex-held-refused";
  const manager = newManager(mesh), output = hostOutput(manager), reportFile = `${log}.resume-approval`;
  const work = (marker: string) => received().flatMap((launch) => markedTurns(launch, marker));
  const writes = () => permissionUpdates("on-request").length;
  /** Every turn any launch of a seat received, whatever its text. */
  const turns = () => received().flatMap((launch) => launch.recv).filter((row) => row.method === "turn/start" || row.method === "turn/steer").length;
  const record = () => { const saved = readSeatRecord(root, mesh.space, seat); return saved?.state === "asleep" ? { state: saved.state, stopped: saved.stopped !== undefined } : { state: saved?.state ?? "none", stopped: false }; };
  try {
    await manager.start();
    writeFileSync(join(root, ".cotal", "agents", `${seat}.md`), `---\nname: ${seat}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nA held Codex seat.\n`);
    const started = await manager.startAgent({ name: seat, agent: "codex", events: false, fixedOptions: { "approval-policy": ["never", "on-request"] } });
    const up = started.ok && await until(() => rosterRow(mesh, seat)?.status === "idle", 40_000);
    const first = `BEFORE_${seat}`, during = `WHILE_HELD_${seat}`;
    if (up) await mesh.peer.unicastAttributed(rosterRow(mesh, seat)!.card.id, first);
    const ran = up && await until(() => work(first).length === 1 && rosterRow(mesh, seat)?.status === "idle", 20_000);
    const worked = observed(`${label}: the seat ran a turn before the hold`, ran, { up });
    const thread = work(first)[0], writesBefore = writes();
    writeFileSync(`${log}.die-permission-after-bound`, "");
    const answer = worked === true && (await endpointReady(mesh, seat)).ready ? await permissionCommand(mesh, seat, "on-request") : undefined;
    const isHeld = answer === "unknown/internal" && await until(() => rosterRow(mesh, seat)?.condition?.source === "permission-write-unresolved", 25_000);
    const held = observed(`${label}: a permission write without an answer holds the seat`, worked === true ? isHeld : undefined, { code: answer ?? "not-reached", writes: writes() - writesBefore });
    const startsBefore = starts().length, launchesBefore = received().length, turnsBefore = turns();
    if (held === true) await mesh.peer.unicastAttributed(rosterRow(mesh, seat)!.card.id, during);
    const pid = privateManager(manager).agents.get(seat)?.handle.pid;
    if (held === true && pid !== undefined) process.kill(pid, "SIGKILL");
    const isKept = held === true && await until(() => record().stopped && rosterRow(mesh, seat)?.status === "asleep", 40_000);
    await wait(2_000);
    const waiting = isKept ? await keptForSeat(mesh, seat) : 0, taken = isKept ? await keptForSeat(mesh, seat, "taken") : 0;
    const kept = observed(`${label}: the killed seat is kept as stopped with its message, and no app-server or turn started`,
      held === true ? isKept && waiting >= 1 && starts().length === startsBefore && turns() === turnsBefore : undefined,
      { ...record(), waiting, taken, starts: starts().length - startsBefore, turns: turns() - turnsBefore });
    if (!allowed) writeFileSync(reportFile, reported);
    const woke = kept === true ? await manager.wake(seat) : undefined;
    if (!allowed) {
      await wait(2_000);
      const tried = received().slice(launchesBefore), reason = output().includes(`the thread started with approval-policy ${reported}, which its launch does not allow`);
      observed(`${label}: the wake is refused for an approval policy the launch does not allow, before any turn`,
        woke && !woke.ok && reason && tried.length === 1 && opened(tried[0])?.method === "thread/resume" && turns() === turnsBefore, { woke: woke?.ok ?? false, reason, launches: tried.length, turns: turns() - turnsBefore });
      const left = woke ? await keptForSeat(mesh, seat) : 0;
      observed(`${label}: the seat stays kept as stopped with its message`, woke && record().stopped && left >= 1, { ...record(), waiting: left });
      rmSync(reportFile, { force: true });
    }
    const again = allowed ? woke : woke && await manager.wake(seat);
    const resumed = received().at(-1);
    observed(`${label}: ${allowed ? "the" : "a later"} wake resumes the same thread, with an allowed approval policy`,
      again && again.ok && opened(resumed)?.method === "thread/resume" && opened(resumed)?.params?.threadId === thread, { ok: again?.ok ?? false });
    // The seat's durable gives a taker 60 seconds to acknowledge a message before it hands it out again.
    // The two counts before the wake say whether the killed host had taken this one.
    const wokenAt = Date.now(), delivered = again?.ok === true && await until(() => work(during).length > 0, 80_000), seconds = Math.round((Date.now() - wokenAt) / 1000);
    await wait(2_000);
    observed(`${label}: the message sent during the hold then runs once in that thread`, again && delivered && work(during).length === 1 && work(during)[0] === thread,
      { turns: work(during).length, seconds, takenBefore: taken, untakenBefore: waiting - taken });
    observed(`${label}: the unanswered permission write was not sent again`, again && writes() - writesBefore === 1, { writes: writes() - writesBefore });
  } finally {
    rmSync(reportFile, { force: true });
    await manager.stop({ withAgents: true }).catch(() => {});
  }
}

const HELD_CHECKS = 22 + 6 + 8;
const EXPECTED_CHECKS = holdOnly ? HELD_CHECKS : 3 + 6 + 10 + 7 + 7 + HELD_CHECKS;
let mesh: Mesh | undefined;
try {
  mesh = await openMesh();
  if (!holdOnly) {
    await cellSameManager(mesh);
    await cellRestart(mesh, false);
    await cellRestart(mesh, true);
    await cellConversationGone(mesh, "folder");
    await cellConversationGone(mesh, "file");
  }
  await cellPermissionHold(mesh, false);
  await cellPermissionHold(mesh, true);
  await cellHeldThenKept(mesh, "never");
  await cellHeldThenKept(mesh, "untrusted");
} catch (error) {
  // The error's name only: its message and stack can carry paths and ids.
  check(`scenario threw: ${(error as Error).name}`, false);
} finally {
  await mesh?.close();
  rmSync(root, { recursive: true, force: true });
}
if (passed + failed + notReached !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed + notReached} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`codex-wake-after-restart.smoke: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 ? 0 : 1);
