/**
 * Who may resume a workflow run, in each auth mode. The rule these cells assert:
 *
 *   a caller's resume needs the caller to be the admission's caller, and the Manager's boot take-back never takes a run
 *   started with --local. The caller is compared by owner, actor and uid when it is an issued or user-auth caller, and by
 *   owner and actor when it is a static operator, whose uid is a fresh nonce on every command. Which kind a caller is comes
 *   from the evidence the issuer stored at mint, never from the shape of its actor name.
 *
 * Every cell prints a fixed label and counts only. A cell whose setup did not hold is printed NOT REACHED and never
 * counted as red. The run exits 1 on any failed cell or any NOT REACHED cell.
 *
 * Static auth, on one real Manager:
 *  - H1 guard: a hosted run with an issued admission is taken back by the boot take-back. Green before and after the rule.
 *  - C2: a run started with --local and left recorded running is not taken back. Prints runs taken back.
 *  - C1: an issued caller with another actor resumes a released run. Prints resumes accepted and attempts driven.
 *  - S1 guard: a static operator resumes its own run from a new command, so with the same actor and a new uid. This is the
 *    documented recovery path, and it stays accepted.
 *  - S2: an issued caller with the same actor and a new uid. Refused.
 *  - S3: an issued caller whose actor name is the static operator's own, with a new uid. Refused, because the kind is not read
 *    from the name.
 *  - S4: a static operator with another actor. Refused.
 *  - S5 guard: a static operator with the actor of a run an issued caller started. Accepted, which is the stated consequence of
 *    the rule: an instrument with the starter's owner and actor passes whatever kind the starter was.
 *  - S6: a static operator whose evidence cannot be read, its issuance retired after it connected. The kind is then not read as an
 *    instrument, so its new uid is compared and the resume is refused with the rule's sentence.
 *
 * The issuing host, on a plain JetStream broker with a real issued store and real admissions:
 *  - C3: a static-owner caller that is not the admission's caller is not granted the next attempt.
 *  - C4 control: the resume of a --local run is refused by the instance check.
 *  - D0 control: the admission's own user-auth caller is granted.
 *  - D1: another actor of the same derived owner is not granted.
 *  - D2: the same actor with a new uid, as after a re-grant, is not granted.
 *
 * Fixtures. The static cells use the run-host-live rig: a real Manager, the delivery daemon, an issued caller per holder, and
 * a static operator minted as the CLI mints it (mintControlInstrument, one new instrument per command). The released run comes
 * from the real run host wrapped so the suite holds each drive, as managed-run-issuance does: the suite releases the drive at its
 * pause. The --local run is started by runWorkflow in a child process that leaves by itself once the run is parked. The host
 * cells call authorizeRemoteRunAttempt as remote-run-attempt.smoke.ts does, with a served subject, the observed request and the
 * registered declaration written by the suite as in remote-run-admission.smoke.ts.
 *
 * Needs nats-server on PATH and the built packages. Run: tsx bin/smoke/run-resume-modes.smoke.ts
 */
import { execFile as execFileProc, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { workspaceSecretStore } from "@cotal-ai/workspace";

const home = mkdtempSync(join(tmpdir(), "cotal-resumemodes-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

const { connect, TimeoutError } = await import("@nats-io/transport-node");
const {
  createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, standaloneConnectOpts, setupSpaceStreams, resolveService, invokeCommand,
  DEV_OWNER, eventChannel, mintGeneration, mintAcceptedToken, withIssuerSession, registry, RUN_HOST_KIND, COTAL_LANG_RUN_HOST,
  RunJournalPrefixTruncated,
  actorLedgerSource, admissionBucket, createEndpointStreams, createRunAdmission, ensureAdmissionStore, ensureIssuedStores, epRequestSubject,
  issuedBucket, openIssuedStore, openRecordsBucket, readRunAdmission, readRunRecord, remoteManagerActors, replayRunJournal, newTakeoverId, activateRun, wfjStreamName,
} = await import("../../packages/core/dist/index.js");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
const { kvmOf } = await import("../../implementations/manager/smoke/_kvm.js");
const { authDir, saveSpaceAuth, recordMesh, mintControlInstrument } = await import("@cotal-ai/workspace");
const { Manager } = await import("../../implementations/manager/dist/index.js");
// Importing the runtime registers the `cotal-lang` run host the Manager resolves.
await import("../../implementations/runtime/dist/index.js");
const { managerRefusal } = await import("../../implementations/runtime/src/run-command.js");
const { bootBroker } = await import("../../implementations/manager/smoke/_boot-broker.js");
const { bootDeliveryDaemon } = await import("../../implementations/manager/smoke/_boot-delivery.js");
const { authorizeRemoteRunAttempt } = await import("../../implementations/auth/src/manager-authority.js");
const { remoteManagerCurrentRegistrationProof } = await import("../../implementations/auth/src/retained-manager-validation.js");
type EpCallerT = import("@cotal-ai/core").EpCaller;
type ReplyT = import("@cotal-ai/core").EndpointReply;
type RunStatusViewT = import("@cotal-ai/core").RunStatusView;
type RunJournalRowT = import("@cotal-ai/core").RunJournalRow;
type RunHostT = import("@cotal-ai/core").RunHost;
type RunHostDriveT = import("@cotal-ai/core").RunHostDrive;
type Call = (command: string, args?: Record<string, unknown>) => Promise<ReplyT>;

const execFile = promisify(execFileProc);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const notReached: string[] = [];
const counts = (o: Record<string, number>): string => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ");
const c = (label: string, ok: boolean, seen: Record<string, number> = {}): void => {
  if (ok) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ FAIL: ${label} [${counts(seen)}]`); }
};
const unreached = (label: string, why: string): void => {
  notReached.push(label);
  console.log(`  · NOT REACHED: ${label} (${why})`);
};
const until = async <T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read().catch(() => undefined);
    if (v !== undefined || Date.now() > end) return v;
    await wait(200);
  }
};
async function waitForRunGate(call: Call): Promise<void> {
  const missing = await until(async () => {
    const reply = await call("run-resume", { runId: `run-${"0".repeat(32)}` });
    return reply.error?.code === "unavailable" ? undefined : reply;
  }, 15_000);
  if (missing?.error?.code !== "not-found") throw new Error("run gate did not open");
}

const TWO_PAUSES = 'await checkpoint("approve", "Continue?");\nawait checkpoint("finish", "Finish?");\nlog("done");\n';
const ONE_PAUSE = 'const d = await checkpoint("approve", "Ship it?");\nlog("resolved", d.status);\n';
const activations = (v: RunStatusViewT | undefined): number => v?.journal.filter((r) => r.kind === "activation").length ?? 0;
const pausedAt = (v: RunStatusViewT | undefined, step: string): number =>
  v?.journal.some((r: RunJournalRowT) => r.kind === "step" && r.state === "pending" && r.step === step) ? 1 : 0;
/** The refusal sentence the reviewer approved. It names no actor and no uid. */
const REFUSAL = (runId: string): string => `run ${runId} was started by another caller. Resume it from the caller that started it, or start the run again.`;

async function requestRelay(broker: string, filter: () => (subject: string) => boolean) {
  const sockets = new Set<Socket>();
  let dropped = 0;
  const relay = createServer((client) => {
    const upstream = connectSocket(Number(new URL(broker).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    let pending = Buffer.alloc(0);
    const drop = filter();
    client.on("data", (bytes: Buffer) => {
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const [verb, subject = "", ...args] = pending.subarray(0, end).toString().split(" ");
        const publish = verb === "PUB" || verb === "HPUB";
        const length = end + 2 + (publish ? Number(args.at(-1)) + 2 : 0);
        if (pending.length < length) return;
        const frame = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (publish && drop(subject)) dropped++;
        else upstream.write(frame);
      }
    });
  });
  await new Promise<void>((ready, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", ready); });
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("relay has no TCP address");
  return {
    server: `nats://127.0.0.1:${address.port}`,
    dropped: () => dropped,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((done) => relay.close(() => done())); },
  };
}

/** Stall the third replay on the local mediator's socket; operator and driver each use another connection. */
function localRestorationRelay(broker: string, space: string, runId: string) {
  const durable = `${wfjStreamName(space)}.wfj_${runId}_`;
  return requestRelay(broker, () => {
    let reads = 0;
    return (subject) => {
      if (subject.startsWith(`$JS.API.CONSUMER.CREATE.${durable}`)) reads++;
      return reads === 3 && subject.startsWith(`$JS.API.CONSUMER.MSG.NEXT.${durable}`);
    };
  });
}

const scratch: string[] = [home];
let mgr: InstanceType<typeof Manager> | undefined;
let mgrB: InstanceType<typeof Manager> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let brokerA: Awaited<ReturnType<typeof bootBroker>> | undefined;
let closeManagerRelay: (() => Promise<void>) | undefined;
const conns: Awaited<ReturnType<typeof connect>>[] = [];

// The real run host, wrapped so the suite holds each drive it starts.
const realHost = registry.resolve<RunHostT>(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
registry.unregister(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
const drives = new Map<string, RunHostDriveT>();
let resumeReadHold: { runId: string; reached: () => void; wait: Promise<void> } | undefined;
/** A resume whose status read times out, or gets no answer at all. */
let statusTimeoutRun: { runId: string; silent: boolean } | undefined;
let truncatedRestorationRun: string | undefined;
const journalProbes = new Map<string, { kind: "close" | "diagnostic-close" | "diagnostic-timeout" | "diagnostic-ok"; subject?: string;
  fault?: unknown; dropped?: true; orderedClose?: boolean; closed?: boolean }>();
type Planes = import("@cotal-ai/core").RunHostPlanes;
type DriveRequest = import("@cotal-ai/core").RunHostDriveRequest & { restorationCloseSignal?: AbortSignal };

function observeJournalRequest(planes: Planes, request: DriveRequest, probe: NonNullable<ReturnType<typeof journalProbes.get>>, timeout: number): void {
  planes.jsm.consumers.add = async (stream, config) => {
    const jsm = await jetstreamManager(planes.nc, { checkAPI: false, timeout });
    probe.subject = `$JS.API.CONSUMER.CREATE.${stream}.${config.durable_name}.${config.filter_subject}`;
    try { return await jsm.consumers.add(stream, config); }
    catch (error) {
      probe.fault = error;
      probe.orderedClose = request.restorationCloseSignal?.aborted === true;
      probe.closed = planes.nc.isClosed();
      throw error;
    } finally { delete probe.subject; }
  };
}

const observingHost: RunHostT = { ...realHost, drive: (planes, request, mediator) => {
  const probe = request.mode === "existing" ? journalProbes.get(request.runId) : undefined;
  if (probe?.kind.startsWith("diagnostic-")) {
    const get = mediator.jsm.streams.getMessage.bind(mediator.jsm.streams);
    mediator.jsm.streams.getMessage = async (stream, query) => {
      const row = await get(stream, query);
      if ("last_by_subj" in query && /\.(spec|status)$/.test(query.last_by_subj ?? "")
        && query.last_by_subj?.includes(`.run.${request.endpoint}.${request.runId}.`))
        throw Object.assign(new Error("fixture: run record is absent from the driver read"), { code: 10037 });
      return row;
    };
    if (probe.kind !== "diagnostic-ok") observeJournalRequest(planes, request, probe, probe.kind === "diagnostic-timeout" ? 200 : 25_000);
  }
  if (probe?.kind === "close") observeJournalRequest(mediator, request, probe, 25_000);
  const hold = resumeReadHold;
  if (request.mode === "existing" && hold?.runId === request.runId) {
    const add = mediator.jsm.consumers.add.bind(mediator.jsm.consumers);
    mediator.jsm.consumers.add = async (stream, config) => {
      const created = await add(stream, config);
      hold.reached();
      await hold.wait;
      return created;
    };
  }
  if (request.mode === "existing" && statusTimeoutRun?.runId === request.runId) {
    const { silent } = statusTimeoutRun;
    const get = mediator.kv.get.bind(mediator.kv);
    const add = mediator.jsm.consumers.add.bind(mediator.jsm.consumers);
    let restoring = false;
    mediator.jsm.consumers.add = async (stream, config) => {
      const created = await add(stream, config);
      restoring = true;
      await mediator.nc.closed();
      return created;
    };
    mediator.kv.get = async (...args) => {
      const status = await get(...args);
      if (restoring && args[0].endsWith(".status")) {
        if (silent) await new Promise(() => {});
        throw new TimeoutError();
      }
      return status;
    };
  }
  if (request.mode === "existing" && truncatedRestorationRun === request.runId) {
    mediator.jsm.consumers.add = async () => { throw new RunJournalPrefixTruncated(request.runId, 2, 0, 1); };
  }
  const drive = realHost.drive(planes, request, mediator);
  drives.set(request.runId, drive);
  return drive;
} };
registry.register(observingHost);

// ── Static auth ─────────────────────────────────────────────────────────────────────────────
try {
  const spaceA = `resumemodes-${Math.random().toString(36).slice(2, 8)}`;
  const auth = await createSpaceAuth(spaceA);
  brokerA = await bootBroker(auth);
  const servers = brokerA.servers;
  const managerRelay = await requestRelay(servers, () => (subject) => [...journalProbes.values()].some((probe) => {
    if (probe.subject !== subject) return false;
    probe.dropped = true;
    return true;
  }));
  closeManagerRelay = managerRelay.close;
  const wsA = mkdtempSync(join(tmpdir(), "cotal-resumemodes-ws-"));
  scratch.push(wsA);
  mkdirSync(join(wsA, ".cotal", "agents"), { recursive: true });
  saveSpaceAuth(authDir(wsA), auth);
  await setupSpaceStreams({ servers, space: spaceA, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  recordMesh({ space: spaceA, server: servers, root: wsA, mode: "auth", ts: new Date().toISOString() });
  delivery = await bootDeliveryDaemon({ space: spaceA, servers, auth, reloadStoreIdentity: workspaceSecretStore(wsA).identity });
  mgr = new Manager({ space: spaceA, servers: managerRelay.server, runtime: "pty", workspaceRoot: wsA });
  await mgr.start();

  const invoke = async (nc: Awaited<ReturnType<typeof connect>>, caller: EpCallerT, command: string, args?: Record<string, unknown>): Promise<ReplyT> => {
    const service = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    return (await invokeCommand(nc, spaceA, service, command, args, {
      deadlineMs: 30_000, currentEpoch: async () => service.responder.epoch,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
    })).reply;
  };

  // A holder of the run capability with an issued credential of its own and a standing connection. Its actor is its own,
  // or the one named, in which case it is a second caller of that actor with a new lifecycle uid.
  async function holder(actor?: string) {
    const id = newIdentity();
    const uid = mintLifecycleUid();
    const named = actor ?? id.id;
    const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const caller = { owner: DEV_OWNER, actor: named, uid, generation: issued.generation } as EpCallerT;
    const creds = await withIssuerSession({ servers, space: spaceA, auth, tls: false }, (s) =>
      mintCreds(auth, id, "agent", { ...(actor !== undefined ? { principal: { owner: DEV_OWNER, actor } } : {}), lifecycleUid: uid, capabilities: ["run"], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: named })], expiresInSeconds: 3600, issued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    conns.push(nc);
    const bind = async (): Promise<Call> => async (command, args) => invoke(nc, caller, command, args);
    return { actor: named, bind };
  }

  // A static operator as the CLI is one: every command mints a new instrument, so the uid is new each time and the actor
  // is the operator's own.
  const operator = (actor: string): Call => async (command, args) => {
    const { creds, epCaller } = await mintControlInstrument({ server: servers, space: spaceA, tlsRequired: false, auth }, "privileged", undefined, actor);
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try { return await invoke(nc, epCaller, command, args); }
    finally { await nc.close().catch(() => undefined); }
  };

  const view = async (call: Call, runId: string): Promise<RunStatusViewT | undefined> => {
    const r = await call("run-status", { runId });
    return r.ok ? r.data as RunStatusViewT : undefined;
  };

  const starter = await holder();
  const second = await holder();
  let callStarter = await starter.bind();
  let callSecond = await second.bind();
  await waitForRunGate(callStarter);

  // ── H1 and C2: the boot take-back ─────────────────────────────────────────────────────────
  console.log("H1 and C2. the boot take-back: a hosted run with an issued admission, and a run started with --local");
  {
    const hosted = await callStarter("run-start", { source: ONE_PAUSE, file: "hosted-park.cotal.js" });
    const hostedId = (hosted.data as { runId?: string } | undefined)?.runId ?? "";
    const hostedParked = hostedId === "" ? undefined : await until(async () => {
      const v = await view(callStarter, hostedId);
      return pausedAt(v, "/checkpoint:approve#0") === 1 ? v : undefined;
    }, 15_000);

    const file = join(wsA, "local-park.cotal.js");
    writeFileSync(file, ONE_PAUSE);
    const runtimeUrl = pathToFileURL(resolve("implementations/runtime/dist/index.js")).href;
    // The child is a process of its own: the auth provider a --local run on an auth mesh resolves registers only when the auth package is loaded in it.
    const authUrl = pathToFileURL(resolve("implementations/auth/dist/index.js")).href;
    const childSource = `
await import(${JSON.stringify(authUrl)});
const { runWorkflow } = await import(${JSON.stringify(runtimeUrl)});
const real = console.log;
const logs = [];
console.log = (...a) => { logs.push(a.map(String).join(" ")); };
const run = async (positionals, values = {}) => {
  logs.length = 0;
  await runWorkflow({ values: { server: ${JSON.stringify(servers)}, space: ${JSON.stringify(spaceA)}, local: true, ...values }, positionals, raw: [] });
  return logs.join("\\n");
};
let startEnded = "";
run(["start"], { file: ${JSON.stringify(file)}, "admit-read": "none", "admit-publish": "none" }).then(() => { startEnded = "returned"; }, () => { startEnded = "threw"; });
let id = "";
for (let i = 0; i < 100 && id === ""; i++) { await new Promise((r) => setTimeout(r, 100)); id = /starting run (run-[0-9a-f]+) on endpoint/.exec(logs.join("\\n"))?.[1] ?? ""; }
// The run parks at its pause within moments. The driver then leaves on its own, with no release written, so the run stays recorded running. The parent reads the parked state from the run's status, not from this process's text.
if (id !== "") { await new Promise((r) => setTimeout(r, 6000)); real("LOCAL_RUN " + id); }
// Closed exit codes: 3 the start never named its run (start ended threw: 5, returned: 6).
process.exit(id !== "" ? 0 : startEnded === "threw" ? 5 : startEnded === "returned" ? 6 : 3);
`;
    const child = await execFile(process.execPath, ["--input-type=module", "-e", childSource], {
      cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 60_000,
    }).then((r) => ({ out: r.stdout, code: 0 }), (e: { code?: unknown }) => ({ out: "", code: typeof e.code === "number" ? e.code : -1 }));
    const localId = /LOCAL_RUN (run-[0-9a-f]+)/.exec(child.out)?.[1] ?? "";
    const recorded = localId === "" ? undefined : await view(callStarter, localId);
    const parkedAtPause = pausedAt(recorded, "/checkpoint:approve#0");
    const localReady = localId !== "" && recorded?.status?.state === "running" && activations(recorded) === 1 && parkedAtPause === 1;
    const hostedReady = hostedParked !== undefined && hostedParked.status?.state === "running" && activations(hostedParked) === 1;
    if (!hostedReady) unreached("H1", `the hosted run was not recorded running, parked at its pause, with one activation; state ${hostedParked?.status?.state ?? "unread"}`);
    if (!localReady) unreached("C2", `the --local run was not recorded running, parked at its pause, with one activation after its driver left; child exit ${child.code}, state ${recorded?.status?.state ?? "unread"}, activations ${activations(recorded)}, parked ${parkedAtPause}`);
    if (hostedReady || localReady) {
      await mgr?.stop({ withAgents: true });
      mgr = undefined;
      mgrB = new Manager({ space: spaceA, servers: managerRelay.server, runtime: "pty", workspaceRoot: wsA });
      await mgrB.start();
      callStarter = await starter.bind();
      callSecond = await second.bind();
      await waitForRunGate(callStarter);
      if (hostedReady) {
        const after = await until(async () => {
          const v = await view(callStarter, hostedId);
          return activations(v) >= 2 ? v : undefined;
        }, 15_000) ?? await view(callStarter, hostedId);
        c("the boot take-back takes back a hosted run with an issued admission", activations(after) >= 2, { "runs taken back": Math.max(0, activations(after) - 1) });
      }
      if (localReady) {
        const after = await until(async () => {
          const v = await view(callStarter, localId);
          return activations(v) >= 2 ? v : undefined;
        }, 4_000) ?? await view(callStarter, localId);
        if (after === undefined) unreached("C2", "the run is not readable after the Manager restarted");
        else {
          const taken = Math.max(0, activations(after) - 1);
          c("the boot take-back does not take a --local run", taken === 0, { "runs taken back": taken });
        }
        const relay = await localRestorationRelay(servers, spaceA, localId);
        try {
          const result = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "resume", localId, "--local", "--space", spaceA, "--server", relay.server], {
            cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" }, timeout: 40_000,
          }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code?: number; stdout?: string; stderr?: string }) => error);
          const afterCut = await view(callStarter, localId);
          const epochs = afterCut?.journal.flatMap((row) => row.kind === "activation" ? [row.epoch] : []);
          console.log(`  local restoration cut: ${JSON.stringify({ code: result.code, stdout: result.stdout, stderr: result.stderr, dropped: relay.dropped(), epochs, status: afterCut?.status })}`);
          c("local resume records its activation before the pause-rearm journal read times out",
            relay.dropped() > 0 && epochs?.join(",") === "1,2" && afterCut?.status?.epoch === recorded?.status?.epoch);
          c("the local CLI reports the timed-out restoration read as a release after activation", result.code === 2
            && /released.*activation was recorded.*journal read timed out during restoration/i.test(result.stdout ?? "")
            && !result.stdout?.includes(": log "));
        } finally { await relay.close(); }
      }
    }
  }

  // ── The resume cells ──────────────────────────────────────────────────────────────────────
  /** Start a two pause run as `start`, release its drive at the first pause, answer it, and wait until the run reads released. */
  async function releasedRun(start: Call, file: string): Promise<{ runId: string } | { why: string }> {
    const started = await start("run-start", { source: TWO_PAUSES, file });
    const runId = (started.data as { runId?: string } | undefined)?.runId ?? "";
    if (runId === "") return { why: "the run did not start" };
    const parked = await until(async () => {
      const v = await view(start, runId);
      return pausedAt(v, "/checkpoint:approve#0") === 1 ? v : undefined;
    }, 15_000);
    const drive = drives.get(runId);
    if (parked === undefined || drive === undefined) return { why: "the run did not park at its first pause under a held drive" };
    // Fault injection at a real pause, as managed-run-issuance does: the attempt is released, then the pause is answered
    // so the drive reaches the boundary where it ends.
    drive.release("resume cell: the first attempt is released at its pause");
    const answer = await start("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: true });
    const ended = await Promise.race([drive.done.then((o) => o.status), wait(15_000).then(() => "timeout")]);
    if (ended !== "released") return { why: `the held drive did not end released; the answer was ${answer.ok ? "accepted" : `refused with code ${String(answer.error?.code ?? "none").replace(/[^a-z-]/g, "")}`}` };
    const released = await until(async () => {
      const v = await view(start, runId);
      return v?.status?.state === "released" ? v : undefined;
    }, 15_000);
    return released === undefined ? { why: "the run did not reach the released state" } : { runId };
  }

  /** One resume by `resumer` of a released run another caller started. `expectAccepted` says which side the rule is on. */
  async function resumeCell(id: string, label: string, start: Call, resumer: Call, expectAccepted: boolean): Promise<void> {
    const made = await releasedRun(start, `${id.toLowerCase()}.cotal.js`);
    if ("why" in made) { unreached(id, made.why); return; }
    const { runId } = made;
    if (!(await resumer("run-status", { runId })).ok) { unreached(id, "the resuming caller is not served: its own run-status was refused"); return; }
    const before = activations(await view(start, runId));
    const reply = await resumer("run-resume", { runId });
    if (!reply.ok && reply.error?.code !== "permission-denied") { unreached(id, `the resume was refused for a reason other than the caller; code ${String(reply.error?.code ?? "none").replace(/[^a-z-]/g, "")}`); return; }
    const accepted = reply.ok ? 1 : 0;
    // The resumed drive records its activation first and reaches the next pause a moment later, so the read waits for both.
    const after = accepted === 1 ? await until(async () => {
      const v = await view(start, runId);
      return activations(v) > before && pausedAt(v, "/checkpoint:finish#0") === 1 ? v : undefined;
    }, 15_000) ?? await view(start, runId) : await view(start, runId);
    const driven = Math.max(0, activations(after) - before);
    c(label, expectAccepted ? accepted === 1 && driven >= 1 : accepted === 0,
      { "resumes accepted": accepted, "attempts driven": driven, "steps parked at finish": pausedAt(after, "/checkpoint:finish#0") });
    // Only a refusal can be read for its words; an accepted resume has none.
    if (!expectAccepted && accepted === 0) c(`${id}: the refusal says what to do and names no caller`, String(reply.error?.message ?? "").includes(REFUSAL(runId)));
  }

  console.log("C1. static auth: an issued caller with another actor resumes a run another caller started");
  await resumeCell("C1", "a caller that is not the run's own and holds no grant on it has its resume refused", callStarter, callSecond, false);

  const opActor = (digit: string): string => `cli_${digit.repeat(60)}`;

  console.log("S1. static operator: a new command with the same actor resumes the operator's own run");
  await resumeCell("S1", "a static operator resuming its own run from a new command is accepted", operator(opActor("1")), operator(opActor("1")), true);

  console.log("S2. an issued caller with the same actor and a new uid");
  {
    const first = await holder();
    const again = await holder(first.actor);
    await resumeCell("S2", "an issued caller with the starter's actor and a new uid has its resume refused", await first.bind(), await again.bind(), false);
  }

  console.log("S3. an issued caller whose actor name is a static operator's");
  {
    const lookalike = await holder(opActor("2"));
    await resumeCell("S3", "an issued caller named like the static operator, with a new uid, has its resume refused", operator(opActor("2")), await lookalike.bind(), false);
  }

  console.log("S4. a static operator with another actor");
  await resumeCell("S4", "a static operator with another actor has its resume refused", operator(opActor("3")), operator(opActor("4")), false);

  // The accepted consequence of the rule, pinned so it is read and not found: an instrument with the starter's owner and actor
  // passes whatever kind the starter was. Minting an instrument takes the mesh operator's static credential, which already holds
  // full authority over the mesh, so the comparison prevents mistakes and is not a boundary between that operator and its runs.
  console.log("S5. a static operator with the actor of a run an issued caller started");
  {
    const issuedStarter = await holder();
    await resumeCell("S5", "a static operator with the starter's owner and actor resumes an issued caller's run, as accepted", await issuedStarter.bind(), operator(issuedStarter.actor), true);
  }

  // The evidence read that decides the kind fails: the resuming caller's issuance is retired after it connected, so the host's
  // read of it is refused. The caller is then not an instrument and its uid is compared, which is new, so the resume is refused with
  // the rule's own sentence. A refusal for any other reason does not pass this cell: the sentence is what is asserted.
  console.log("S6. a static operator whose evidence cannot be read");
  {
    const losesEvidence = (actor: string): Call => async (command, args) => {
      const { creds, epCaller } = await mintControlInstrument({ server: servers, space: spaceA, tlsRequired: false, auth }, "privileged", undefined, actor);
      const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
      try {
        if (command === "run-resume")
          await withIssuerSession({ servers, space: spaceA, auth, tls: false }, (s) => s.store.retire({ space: spaceA, owner: epCaller.owner, actor: epCaller.actor, uid: epCaller.uid, generation: epCaller.generation } as never));
        return await invoke(nc, epCaller, command, args);
      } finally { await nc.close().catch(() => undefined); }
    };
    await resumeCell("S6", "a static operator whose evidence cannot be read is compared by uid and has its resume refused", operator(opActor("5")), losesEvidence(opActor("5")), false);
  }

  console.log("S7. the hosted resume reply when activation lands but restoration has not finished");
  {
    const made = await releasedRun(callStarter, "slow-restoration.cotal.js");
    if ("why" in made) unreached("S7", made.why);
    else {
      const { runId } = made;
      const before = await view(callStarter, runId);
      let markReached!: () => void;
      let releaseRead!: () => void;
      const reached = new Promise<void>((resolve) => { markReached = resolve; });
      const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
      resumeReadHold = { runId, reached: markReached, wait: gate };
      const log = console.error;
      const attemptLines: string[] = [];
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        if (line.startsWith(`run ${runId}: `)) attemptLines.push(line);
        log(...args);
      };
      const pendingReply = callStarter("run-resume", { runId });
      try {
        const held = await Promise.race([reached.then(() => true), pendingReply.then(() => false)]);
        const during = await view(callStarter, runId);
        const activated = held && activations(during) === activations(before) + 1
          && during?.status?.epoch === before?.status?.epoch;
        c("the Manager's restoration read is waiting after a new durable activation and before a new status", activated);
        const reply = await pendingReply;
        console.log(`  hosted resume reply: ${JSON.stringify(reply.error ?? reply.data)}`);
        c("the hosted resume reply confirms the recorded activation and says this attempt's status was not confirmed",
          reply.error?.code === "unavailable" && reply.error.outcome === "executed"
          && /activation (?:was )?(?:recorded|landed)/i.test(reply.error.message)
          && /status could not be confirmed/i.test(reply.error.message));
        // The reply follows the Manager's close of the stalled attempt. Let that read observe it.
        releaseRead();
        const closed = await until(async () => attemptLines.find((line) => /: (released|failed) - /.test(line)), 5_000);
        const after = await view(callStarter, runId);
        const statusUnchanged = after !== undefined && after.status?.epoch === before?.status?.epoch
          && after.status?.state === "released" && activations(after) === activations(before) + 1;
        console.log(`  hosted resume after close: ${JSON.stringify({ line: closed, status: after?.status, activations: activations(after) })}`);
        c("the Manager's restoration close preserves the prior durable status and the new activation", statusUnchanged);
        c("the Manager logs its restoration close as a release rather than a program failure",
          closed?.includes(": released - ") === true && /activation (?:was )?(?:recorded|landed)/i.test(closed));
      } finally {
        console.error = log;
        releaseRead();
        resumeReadHold = undefined;
        await pendingReply.catch(() => undefined);
      }
    }
  }

  for (const silent of [false, true]) {
    const how = silent ? "status read without an answer" : "status timeout";
    const made = await releasedRun(callStarter, `restoration-and-status-${silent ? "silence" : "timeout"}.cotal.js`);
    if ("why" in made) { unreached(`restoration and ${how}`, made.why); continue; }
    const { runId } = made;
    const before = await view(callStarter, runId);
    statusTimeoutRun = { runId, silent };
    try {
      const reply = await callStarter("run-resume", { runId });
      const observed = await view(callStarter, runId);
      const outcome = await drives.get(runId)?.done;
      c(`a ${how} during journal restoration still reports the recorded activation`,
        reply.error?.code === "unavailable" && reply.error.outcome === "executed"
        && /activation was recorded.*status timed out/i.test(reply.error.message));
      c(`after the Manager closes the journal read of a ${how}, the attempt is released and its activation remains recorded`,
        outcome?.status === "released" && /activation was recorded/i.test(outcome.reason.message)
        && activations(observed) === activations(before) + 1 && observed?.status?.epoch === before?.status?.epoch);
    } finally { statusTimeoutRun = undefined; }
  }

  const fenced = await releasedRun(callStarter, "restoration-superseded.cotal.js");
  if ("why" in fenced) unreached("superseded restoration", fenced.why);
  else {
    const { runId } = fenced;
    const before = await view(callStarter, runId);
    const epoch = (before?.status?.epoch ?? 0) + 2;
    const takeoverId = newTakeoverId();
    const creds = await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId, epoch, instanceId: mintLifecycleUid() } });
    const rival = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    let readReached!: () => void;
    let releaseRead!: () => void;
    const reached = new Promise<void>((resolve) => { readReached = resolve; });
    resumeReadHold = { runId, reached: readReached, wait: new Promise<void>((resolve) => { releaseRead = resolve; }) };
    const pending = callStarter("run-resume", { runId });
    try {
      const held = await Promise.race([reached.then(() => true), pending.then(() => false)]);
      if (!held) unreached("superseded restoration", "the Manager did not reach its restoration read");
      else {
        const during = await view(callStarter, runId);
        await activateRun(jetstream(rival), await jetstreamManager(rival), { space: spaceA, runId, holder: "rival", epoch,
          fencingToken: (before?.status?.fencingToken ?? 0) + 2, takeoverId, at: Date.now(), expect: "existing" });
        releaseRead();
        const reply = await pending;
        const outcome = await drives.get(runId)?.done;
        const after = await view(callStarter, runId);
        const epochs = after?.journal.flatMap((row) => row.kind === "activation" ? [row.epoch] : []);
        console.log(`  superseded restoration: ${JSON.stringify({ reply: reply.error ?? reply.data, outcome, during: activations(during), epochs, status: after?.status })}`);
        c("a rival fences the acknowledged resume at the restoration authority check", activations(during) === 2 && epochs?.join(",") === "1,2,3"
          && after?.status?.epoch === before?.status?.epoch && outcome?.status === "failed" && outcome.error.name === "RunScopeDenied");
        c("the hosted reply preserves the recorded activation and the underlying authority error", reply.error?.code === "unavailable"
          && reply.error.outcome === "executed" && /activation was recorded.*RunScopeDenied/i.test(reply.error.message));
      }
    } finally {
      releaseRead();
      resumeReadHold = undefined;
      await pending.catch(() => undefined);
      await rival.close();
    }
  }

  const truncated = await releasedRun(callStarter, "restoration-truncated.cotal.js");
  if ("why" in truncated) unreached("truncated restoration", truncated.why);
  else {
    const { runId } = truncated;
    const before = await view(callStarter, runId);
    truncatedRestorationRun = runId;
    try {
      const reply = await callStarter("run-resume", { runId });
      const after = await view(callStarter, runId);
      const outcome = await drives.get(runId)?.done;
      const cli = managerRefusal("run-resume", spaceA, { runId }, reply.error);
      console.log(`  truncated restoration: ${JSON.stringify({ reply: reply.error ?? reply.data, outcome, cli: cli.code })}`);
      c("the acknowledged resume retains its activation and truncated-journal release",
        activations(after) === activations(before) + 1 && after?.status?.epoch === before?.status?.epoch
        && outcome?.status === "released" && outcome.reason.name === "RunJournalPrefixTruncated");
      c("the hosted CLI treats an acknowledged early release as unconfirmed status", reply.error?.code === "unavailable"
        && reply.error.outcome === "executed" && /activation was recorded.*RunJournalPrefixTruncated/i.test(reply.error.message)
        && cli.outcome === "unknown" && cli.code === "OPERATION_UNKNOWN");
    } finally { truncatedRestorationRun = undefined; }
  }

  await Promise.all((["close", "diagnostic-close", "diagnostic-timeout", "diagnostic-ok"] as const).map(async (kind) => {
    const made = await releasedRun(callStarter, `journal-${kind}.cotal.js`);
    if ("why" in made) { unreached(kind, made.why); return; }
    const { runId } = made;
    const before = await view(callStarter, runId);
    const probe: NonNullable<ReturnType<typeof journalProbes.get>> = { kind };
    journalProbes.set(runId, probe);
    try {
      const reply = await callStarter("run-resume", { runId });
      const outcome = await drives.get(runId)?.done;
      const after = await view(callStarter, runId);
      const landed = activations(after) - activations(before);
      const fault = probe.fault instanceof Error ? { name: probe.fault.name, message: probe.fault.message, cause: String(probe.fault.cause) } : undefined;
      console.log(`  journal ${kind}: ${JSON.stringify({ reply: reply.error ?? reply.data, outcome, landed, status: after?.status, fault,
        orderedClose: probe.orderedClose, closed: probe.closed, dropped: probe.dropped })}`);
      const noNewStatus = before?.status?.epoch === after?.status?.epoch;
      if (kind === "diagnostic-ok") {
        c("a readable journal with no spec still leads to a genuine precondition refusal", landed === 0 && noNewStatus
          && reply.error?.code === "failed-precondition" && /has a journal but no record/i.test(reply.error.message));
      } else {
        c(`${kind}: the named broker request was interrupted with the expected activation evidence`, fault !== undefined
          && probe.dropped === true && landed === (kind === "close" ? 1 : 0) && noNewStatus);
        c(`${kind}: the interruption releases the attempt without a false program failure`, outcome?.status === "released"
          && outcome.reason.name === "ResumeJournalReadInterrupted" && /journal/i.test(outcome.reason.message)
          && (kind === "diagnostic-timeout" || probe.orderedClose === true && /closed by the Manager|Manager closed/i.test(outcome.reason.message)));
        if (kind === "diagnostic-timeout") c("a settled diagnostic timeout is transient without a new activation", reply.error?.code === "unavailable"
          && reply.error.outcome === "not-executed" && /missing run record/i.test(reply.error.message));
      }
    } finally { journalProbes.delete(runId); }
  }));
} catch {
  unreached("static cells", "the static rig threw before every cell ran");
}

// ── The issuing host ────────────────────────────────────────────────────────────────────────
const SL = "resumesl";
const OWNER = DEV_OWNER;
const DERIVED = `u_${"a".repeat(26)}`;
const ACCOUNT = `A${"A".repeat(55)}`;
const SECRET = "suite-proof-secret";
const slPort = await freePort();
const slDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const slBroker = spawn("nats-server", ["-js", "-sd", slDir, "-p", String(slPort), "-a", "127.0.0.1"], { stdio: "ignore" });
const slRelease = teardownOnSignal(slBroker, slDir);
let slStep = "broker start";
try {
  const slServers = `nats://127.0.0.1:${slPort}`;
  await awaitBrokerReady(() => connect({ servers: slServers }).then((n) => n.close().then(() => true), () => false), { servers: slServers, attempts: 50, delayMs: 100 });
  const nc = await connect({ servers: slServers });
  conns.push(nc);
  const jsm = await jetstreamManager(nc);
  const kvm = kvmOf(nc);
  slStep = "endpoint streams";
  await createEndpointStreams(jsm, kvm, SL);
  slStep = "admission and issued stores";
  await ensureAdmissionStore(jsm, kvm, SL);
  await ensureIssuedStores(jsm, kvm, SL);
  slStep = "opening the stores";
  const admissions = await kvm.open(admissionBucket(SL));
  const records = await openRecordsBucket(nc, SL, { create: true });
  const issuedStore = openIssuedStore(await kvm.open(issuedBucket(SL)), jsm, SL);
  slStep = "registration proof";

  const instanceId = mintLifecycleUid();
  const identities = { supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id }, goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id } };
  const gate = { state: "open" as const, principal: `${OWNER}.${remoteManagerActors(instanceId).serve}`, processEpoch: 3, registrationRevision: 7 };
  const base = { v: 1, kind: "manager-run-attempt", space: SL, actor: "cli", instanceId, managerLifecycleUid: mintLifecycleUid(), accountPublicKey: ACCOUNT, processEpoch: 3, identities } as const;
  const proof = remoteManagerCurrentRegistrationProof(SECRET, OWNER, base, gate);

  const liveKeys = new Set<string>(["gate-a"]);
  const source = { space: SL, bucket: "cotal_lifecycle_admit", key: "gate-a" };
  type Who = { owner: string; actor: string; uid: string; generation: string };
  const newRun = () => `run-${Buffer.from(mintGeneration(Math.floor(Date.now() / 1000) + 172_800).slice(8, 24)).toString("hex").slice(0, 32)}`;
  // A caller with a live issued generation that may publish a run-resume as itself. A user-auth caller is bound to its actor-ledger
  // row (its source), as the callout binds it; a static-owner caller here is bound to a gate.
  async function issue(actor: string, owner: string = OWNER, uid: string = mintLifecycleUid(), ledger = false): Promise<Who> {
    const caller = { owner, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800) };
    const row = ledger ? actorLedgerSource(SL, owner, actor, uid) : source;
    liveKeys.add(row.key);
    const allow = { mode: "patterns", patterns: [`cotal.${SL}.ep.v1.inst.manager.*.run-resume.${owner}.${actor}.>`] } as const;
    const prepared = await issuedStore.stage({ version: 1, ref: { space: SL, ...caller }, sources: [row], permissions: { publish: { allow, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } } });
    await issuedStore.release(prepared, async () => {});
    // The caller as an admission and a served subject carry it: the four coordinates and no space.
    return caller;
  }
  const admit = (runId: string, caller: { owner: string; actor: string; uid: string; generation?: string }, instance: string, provenance: Record<string, unknown>) => createRunAdmission(admissions, {
    version: 1, space: SL, endpoint: "manager", runId, instanceId: instance, caller: caller as never,
    ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
    provenance: provenance as never, admittedAt: Date.now(),
  });
  const served = (caller: Who) =>
    epRequestSubject(SL, { route: { mode: "inst", instanceId }, endpoint: "manager", command: "run-resume", caller: caller as never, nonce: "n".repeat(24) });
  const declared = { class: "ephemeral" as const, inputDigest: "in", outputDigest: "out" };
  // "granted", or the refusal's text kept in memory for classification and never printed.
  const resumeAttempt = (runId: string, caller: Who): Promise<string> => authorizeRemoteRunAttempt({
    request: { ...base, requestId: `req-${mintLifecycleUid()}`, registrationProof: proof, attempt: { runId, takeoverId: "t".repeat(16), epoch: 1, fencingToken: 1, driverId: newIdentity().id, mediatorId: newIdentity().id, served: served(caller) } },
    owner: OWNER, space: SL, accountPublicKey: ACCOUNT, proofSecret: SECRET, endpoint: "manager",
    observeManagerGate: async () => gate,
    readAdmission: (id: string) => readRunAdmission(jsm, SL, "manager", id),
    readRunStatus: async (id: string) => (await readRunRecord(records, "manager", id))?.status?.value,
    readJournal: (id: string) => replayRunJournal(jetstream(nc), jsm, SL, id, newTakeoverId()),
    checkpointWaiting: async () => false,
    checkpointSettled: async () => false,
    issued: issuedStore,
    sourceIsLive: async (s: { key: string }) => liveKeys.has(s.key),
    isLiveManagedActor: () => false,
    takeObserved: async () => ({ operation: { command: "run-resume", runId }, envelope: { class: declared.class, op: { endpoint: "manager", command: "run-resume", inputDigest: declared.inputDigest, outputDigest: declared.outputDigest } } }) as never,
    registeredCommand: async () => declared as never,
  } as never).then(() => "granted", (e: Error) => `refused: ${e.message}`);

  slStep = "issuing the callers";
  const alice = await issue("alice");
  const bob = await issue("bob");
  const dCli = await issue("cli", DERIVED, mintLifecycleUid(), true);
  const dOther = await issue("other", DERIVED, mintLifecycleUid(), true);
  const dRegrant = await issue("cli", DERIVED, mintLifecycleUid(), true);

  console.log("C3. signerless: a static-owner caller resumes another static-owner's run");
  {
    const run = newRun();
    slStep = "C3 admission";
    await admit(run, alice, instanceId, { kind: "operator", by: "suite", reason: "fixture" });
    slStep = "C3 grant call";
    const own = await resumeAttempt(run, alice);
    if (own !== "granted") unreached("C3", "the admission's own caller was not granted its resume, so the fixture does not hold");
    else {
      const other = await resumeAttempt(run, bob);
      c("a static-owner caller that is not the admission's caller is not granted the run's attempt",
        other !== "granted", { "grants issued": other === "granted" ? 1 : 0 });
    }
  }

  console.log("C4. signerless control: the resume of a --local run is refused");
  {
    const run = newRun();
    // The fields admitLocal writes: the caller is the CLI process's holder, the instance is that process's own id.
    const localCaller = { owner: OWNER, actor: "cli_run_ab12cd34", uid: mintLifecycleUid() };
    slStep = "C4 admission";
    await admit(run, localCaller, "z".repeat(26), { kind: "operator", by: localCaller.actor, reason: "cotal run start --local" });
    slStep = "C4 grant call";
    const refused = await resumeAttempt(run, alice);
    if (refused === "granted") c("the resume of a --local run is refused by the host", false, { "grants issued": 1 });
    else if (!refused.includes("another manager instance")) unreached("C4", "the refusal is not the instance check");
    else c("the resume of a --local run is refused by the host", true);
  }

  console.log("D0, D1 and D2. signerless: a user-auth caller of a derived owner");
  {
    const run = newRun();
    slStep = "D admission";
    await admit(run, dCli, instanceId, { kind: "operator", by: "suite", reason: "fixture" });
    slStep = "D0 grant call";
    const own = await resumeAttempt(run, dCli);
    if (own !== "granted") unreached("D0", "the admission's own user-auth caller was not granted its resume, so the fixture does not hold");
    else {
      c("the admission's own user-auth caller is granted its resume", true);
      slStep = "D1 grant call";
      const otherActor = await resumeAttempt(run, dOther);
      c("another actor of the same derived owner is not granted the run's attempt", otherActor !== "granted", { "grants issued": otherActor === "granted" ? 1 : 0 });
      slStep = "D2 grant call";
      const regranted = await resumeAttempt(run, dRegrant);
      c("the same actor under a new uid, as after a re-grant, is not granted the run's attempt", regranted !== "granted", { "grants issued": regranted === "granted" ? 1 : 0 });
    }
  }
} catch (e) {
  const errorName = typeof (e as { name?: unknown })?.name === "string" ? (e as { name: string }).name.replace(/[^A-Za-z0-9]/g, "") : typeof e;
  unreached("signerless cells", `the signerless rig threw at the step: ${slStep}; error type ${errorName}`);
} finally {
  await killAndAwaitExit(slBroker);
  rmSync(slDir, { recursive: true, force: true });
  slRelease();
}

for (const nc of conns) await nc.close().catch(() => undefined);
try { await mgr?.stop({ withAgents: true }); } catch { /* teardown */ }
try { await mgrB?.stop({ withAgents: true }); } catch { /* teardown */ }
try { await delivery?.stop(); } catch { /* teardown */ }
await closeManagerRelay?.();
await brokerA?.stop().catch(() => undefined);
for (const d of scratch) rmSync(d, { recursive: true, force: true });

console.log(`run-resume-modes: ${pass} passed, ${fail} failed, ${notReached.length} not reached`);
process.exit(fail === 0 && notReached.length === 0 ? 0 : 1);
