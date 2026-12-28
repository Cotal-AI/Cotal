/**
 * A hosted workflow run whose broker goes away for longer than its reads are retried, against the real
 * manager, the real runtime host and a real broker that is stopped and started again.
 *
 * A waiting turn stays with the agent that works on it. The agent is a stub: this suite pulls and yields
 * its turns with the agent's own credential. Presence is lost with the broker's memory, and the suite sets
 * the space up again a few seconds after the restart, as `cotal up` does.
 *
 * Needs nats-server on PATH. Run: pnpm smoke:run-broker-outage-live
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "cotal-outage-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

const { connect } = await import("@nats-io/transport-node");
const { jetstream } = await import("@nats-io/jetstream");
const {
  DEV_OWNER, EP_UNANSWERED, EpEnvelopeError, chatSubject, createSpaceAuth, eventChannel, invokeCommand, mintAcceptedToken, mintCreds, mintGeneration, mintLifecycleUid, newIdentity,
  registry, resolveService, setupSpaceStreams, standaloneConnectOpts, withIssuerSession,
} = await import("../../packages/core/dist/index.js");
const { agentLifecycleSecretFilePaths, authDir, saveSpaceAuth, workspaceSecretStore } = await import("@cotal-ai/workspace");
const { Manager } = await import("../../implementations/manager/dist/index.js");
// Importing the runtime registers the run host that the manager resolves.
const { MeshHandler } = await import("../../implementations/runtime/dist/index.js");
const { bootBroker } = await import("../../implementations/manager/smoke/_boot-broker.js");
const { bootDeliveryDaemon } = await import("../../implementations/manager/smoke/_boot-delivery.js");
const { hostTimerWriter } = await import("../../implementations/manager/smoke/_timer-writer.js");
type EpCaller = import("@cotal-ai/core").EpCaller;
type RunStatusView = import("@cotal-ai/core").RunStatusView;
type StepRow = Extract<import("@cotal-ai/core").RunJournalRow, { kind: "step" }>;

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> => {
  for (const end = Date.now() + ms; ; await wait(200)) {
    const value = await read().catch(() => undefined);
    if (value !== undefined || Date.now() > end) return value;
  }
};
const OUTAGE_MS = Number(process.env.OUTAGE_MS ?? 60_000);

/** Every `turn` the runs asked the manager for, by agent. */
const sent: string[] = [];
/** Set to lose the next `turn`: what happens before the run hears that nobody answered. */
let lose: (() => Promise<void>) | undefined;
const bytes: string[] = [];
const handler = MeshHandler.prototype as unknown as { invokeManager(service: unknown, command: string, args: { payload?: string } | undefined, opts: { id?: string }): Promise<unknown> };
const invokeManager = handler.invokeManager;
handler.invokeManager = function (service, command, args, opts) {
  if (command === "turn") { sent.push(opts.id ?? ""); bytes.push(args?.payload ?? ""); }
  if (command === "turn" && lose !== undefined) {
    const losing = lose;
    lose = undefined;
    return losing().then(() => { throw new EpEnvelopeError("deadline-exceeded", "no reply", [{ kind: EP_UNANSWERED, endpoint: "manager", command, rail: "versioned" }] as never, "unknown"); });
  }
  return invokeManager.call(this, service, command, args, opts);
};

const space = `outage-${Math.random().toString(36).slice(2, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
const root = mkdtempSync(join(tmpdir(), "cotal-outage-ws-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(root), auth);
for (const name of ["long", "short", "lost"]) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nagent: outage-stub\ncapabilities: []\n---\n`);
const stub = resolve("implementations/manager/smoke/e2e-stub.mjs");
registry.register({
  kind: "connector", name: "outage-stub", requires: ["node"], eventChannel,
  buildLaunch: (o: import("@cotal-ai/core").LaunchOpts) => ({
    command: "node", args: [stub],
    env: { COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? broker.servers), COTAL_CREDS: String(o.creds), COTAL_ID: String(o.id), COTAL_NAME: o.name, PATH: process.env.PATH ?? "", ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}) },
  }),
} as unknown as import("@cotal-ai/core").Connector);

let manager: InstanceType<typeof Manager> | undefined, delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined, writerNc: typeof nc, writer: Awaited<ReturnType<typeof hostTimerWriter>> | undefined;
const setUp = async () => await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
try {
  await setUp();
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  writerNc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 250 });
  writer = await hostTimerWriter(writerNc, space);
  manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root, consolePort: 0 });
  await manager.start();
  const agents = (manager as unknown as { agents: Map<string, { id: string; lifecycleUid: string; issued?: { generation: string }; handle: { status(): string } }> }).agents;

  const identity = newIdentity(), uid = mintLifecycleUid();
  const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
  const caller = { owner: DEV_OWNER, actor: identity.id, uid, generation: issued.generation } as EpCaller;
  const creds = await withIssuerSession({ servers: broker.servers, space, auth, tls: false }, (s) => mintCreds(auth, identity, "agent", {
    lifecycleUid: uid, capabilities: ["run", "role:worker"], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: identity.id }), "build"], allowSubscribe: ["build"], expiresInSeconds: 3600,
    issued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] },
  }));
  nc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 250 });
  const service = await resolveService(nc, space, "manager", caller, { deadlineMs: 10_000 });
  const call = async (command: string, args: Record<string, unknown>) =>
    (await invokeCommand(nc!, space, service, command, args, { deadlineMs: 15_000, currentEpoch: async () => 0 })).reply;
  await until(async () => (await call("run-resume", { runId: `run-${"0".repeat(32)}` })).error?.code === "unavailable" ? undefined : true, 15_000);
  const start = async (source: string): Promise<string> => {
    const reply = await call("run-start", { source, file: "outage.cotal.js" });
    if (!reply.ok) throw new Error(`run-start: ${JSON.stringify(reply.error)}`);
    return (reply.data as { runId: string }).runId;
  };
  const view = async (runId: string): Promise<RunStatusView | undefined> => {
    const reply = await call("run-status", { runId });
    return reply.ok ? reply.data as RunStatusView : undefined;
  };
  const step = (v: RunStatusView | undefined, effect: string, state: string) =>
    v?.journal.find((row): row is StepRow => row.kind === "step" && row.effect === effect && row.state === state);
  const pending = (runId: string, effect: string) => until(async () => step(await view(runId), effect, "pending"), 30_000);
  /** Act as the agent `name`, over a connection of its own. */
  const as = async (name: string, command: string, args?: Record<string, unknown>) => {
    const seat = agents.get(name)!;
    const own = readFileSync(agentLifecycleSecretFilePaths(root, space, name, seat.lifecycleUid).creds!, "utf8");
    const me = { owner: DEV_OWNER, actor: seat.id, uid: seat.lifecycleUid, ...(seat.issued ? { generation: seat.issued.generation } : {}) } as EpCaller;
    const conn = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: own, tls: false }), maxReconnectAttempts: 0 });
    try {
      const target = await resolveService(conn, space, "manager", me, { deadlineMs: 8_000 });
      return (await invokeCommand(conn, space, target, command, args, { target: { mode: "self" }, deadlineMs: 8_000, currentEpoch: async () => target.responder.epoch })).reply;
    } finally { await conn.close(); }
  };
  const turnsOf = async (name: string) => ((await as(name, "turn-pending")).data as { turns?: { goalId: string }[] } | undefined)?.turns?.map((turn) => turn.goalId) ?? [];

  const long = await start('const seat = await spawn("long", { events: false }); const r = await turn(seat, { name: "work", deadline: "4h" }); log("ended", r.status);');
  await pending(long, "turn");
  const nap = await start('await sleep("90s", { name: "nap" });');
  await pending(nap, "sleep");
  const listening = await start('const m = await wait(message(channel("build")), { name: "news" }); log("heard", m.id);');
  await pending(listening, "wait");
  const short = await start('const seat = await spawn("short", { events: false }); await turn(seat, { name: "work", deadline: "45s" });');
  const shortTurn = await pending(short, "turn");
  const before = await until(async () => { const turns = await turnsOf("long"); return turns.length ? turns : undefined; }, 15_000);
  check("instrument: the agent has its turn before the broker goes away", before?.length === 1 && shortTurn !== undefined && Date.now() < shortTurn.startedAt! + 20_000, { before, shortTurn });

  await broker.interrupt(async () => { await wait(OUTAGE_MS); });
  await wait(4_000);
  await setUp();

  const after = await until(async () => { const turns = await turnsOf("long"); return turns.length ? turns : undefined; }, 30_000);
  // Long enough for a run that gives the turn up only after the broker is back.
  await wait(15_000);
  const during = await view(long);
  check("a turn waits for its agent while the broker is away", during?.status?.state === "running" && step(during, "turn", "pending") !== undefined, during?.status);
  check("the agent still has the same turn", after?.length === 1 && after[0] === before?.[0], { before, after });
  const yielded = await as("long", "turn-yield", { goalId: before?.[0], status: "done" }).catch((e: Error) => ({ data: undefined, error: e.message }));
  const done = await until(async () => { const v = await view(long); return v?.status?.state === "completed" ? v : undefined; }, 30_000);
  check("its answer ends the turn, and the run completes in the same attempt", (yielded.data as { state?: string } | undefined)?.state === "succeeded" && done?.status?.epoch === 1 && step(done, "turn", "settled")?.outcome === "ok",
    { yielded, status: (await view(long))?.status });
  check("the turn was sent to the agent once", sent.filter((id) => id === before?.[0]).length === 1 && sent.length === 2, sent);
  const late = await until(async () => step(await view(short), "turn", "settled"), 30_000);
  check("a turn whose deadline passed meanwhile ends by its deadline", late?.errorCode === "L4003", late);
  const slept = await until(async () => { const v = await view(nap); return ["completed", "failed"].includes(v?.status?.state ?? "") ? v : undefined; }, 60_000);
  check("a sleep outlasts it too", slept?.status?.state === "completed", (slept ?? await view(nap))?.journal.filter((row) => row.kind === "step"));

  const posted = "01outage-news";
  await jetstream(nc).publish(chatSubject(space, DEV_OWNER, identity.id, "build"), JSON.stringify({
    id: posted, ts: Date.now(), space, from: { id: `${DEV_OWNER}.${identity.id}`, name: "caller" }, channel: "build", parts: [{ kind: "text", text: "green" }],
  }));
  const heard = await until(async () => { const v = await view(listening); return ["completed", "failed"].includes(v?.status?.state ?? "") ? v : undefined; }, 30_000);
  check("a wait for a message that went through the outage gets the one posted after it", heard?.status?.state === "completed" && heard.status.epoch === 1,
    { status: (heard ?? await view(listening))?.status });

  // The broker goes away with a turn's request, so nobody has it. A Manager that is not back yet is
  // asked once more, so the number of requests is not fixed, only that they are all the same.
  sent.length = bytes.length = 0;
  lose = async () => { await broker.interrupt(async () => { await wait(2_000); }); await setUp(); };
  const lost = await start('const seat = await spawn("lost", { events: false }); const r = await turn(seat, { name: "work", deadline: "10m" }); log("ended", r.status);');
  const got = await until(async () => { const turns = await turnsOf("lost"); return turns.length ? turns : undefined; }, 90_000);
  const answered = got && await as("lost", "turn-yield", { goalId: got[0], status: "done" }).catch((e: Error) => ({ data: undefined, error: e.message }));
  const over = await until(async () => { const v = await view(lost); return ["completed", "failed"].includes(v?.status?.state ?? "") ? v : undefined; }, 30_000);
  check("a turn whose request was lost with the broker is asked for again as the same turn, and its run completes in the same attempt",
    got?.length === 1 && sent.length >= 2 && sent.every((id) => id === got[0]) && bytes.every((sentBytes) => sentBytes === bytes[0]) && over?.status?.state === "completed" && over.status.epoch === 1,
    { got, answered, sent, status: (over ?? await view(lost))?.status });
} finally {
  handler.invokeManager = invokeManager;
  await nc?.close().catch(() => {});
  await writer?.stop().catch(() => {});
  await writerNc?.close().catch(() => {});
  await manager?.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop().catch(() => {});
  await broker.stop().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
finish();
process.exit(process.exitCode ?? 0);
