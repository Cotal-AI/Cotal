/**
 * OpenCode sleep-continuation smoke (#11954/#11978): exact-session continuation/reopen, the per-lifecycle
 * session-state file, and the authenticated `quiesce`/`unquiesce` control ops, on BOTH plugin lines.
 *
 *   1. LAUNCH SPEC (no broker, no opencode): `opencodeConnector` declares
 *      `supportsSessionContinuation`/`supportsSessionReopen`/`supportsSleep`; `continueSession` and
 *      `reopenSession` ride env carriers (never argv), are mutually exclusive with each other and
 *      with `resume`, and refuse empty/control-char ids; a managed launch mints
 *      `<workspaceRoot>/.cotal/opencode-sessions/<name>-<lifecycleUid>.json`, removes a stale file,
 *      returns it as `sessionStatePath`, and a continued/reopened launch never re-runs a boot prompt.
 *      A missing/mismatched id creates NO session on either line (POST count 0), and an
 *      empty-string id throws at buildLaunch.
 *   2. PLUGIN 1.x (real nats-server + fake OpenCode HTTP server, in-process): a continued launch
 *      reopens the recorded session id (GET, no create) and persists
 *      `{version:1,sessionId,status:"running"}`; `reopenSession` of an unknown id fails loud with
 *      NO session created; a clean dispose persists `status:"quit"`; control ops answer: a busy
 *      refusal (both the event bus and the server's own /session/status map) and a held-workflow-turn
 *      refusal leave the gate down and `"quit"` untouched; a failed session-state write refuses with
 *      the gate down; an idle `quiesce` freezes presence and holds a DM unacked across a REAL broker
 *      restart (transport down and back while gated), and `unquiesce` restores presence and
 *      dispatches it; a `/new` session switch updates the checkpoint, and a crash there continues
 *      the `/new` id; an initial checkpoint write failure fails the boot.
 *   3. PLUGIN 2.x (same broker shape, `setupCotal` + a fake context): continuation adopts the
 *      recorded id (no create), an unknown `reopenSession` fails the setup, the state file is
 *      written, the control server answers `session`/`quiesce`/`unquiesce` with the same refusal
 *      order (teardown first, already-quiesced read-only), the native idle proof follows the REAL
 *      2.4.3 wire (GET /api/session/active + Session.Info time.busy/time.idle, including the 2.0.20
 *      shape where time.busy is absent), and a shutdown that begins while confirmIdle is held can
 *      never rewrite the teardown's `"quit"` back to `"running"`.
 *   4. TUI CONTROL (startTuiControl + launch.ts's attached-viewer path): detach/reattach over the
 *      authenticated socket, the argv is built per session, a malformed frame is answered as a
 *      refusal instead of crashing the launcher, and the launcher exits cleanly once its serve is
 *      gone even while the viewer control server is attached.
 *
 * Run: pnpm -C extensions/connector-opencode exec tsx smoke/quiesce-continuation.smoke.ts
 */
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageType, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { createHmac, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { connect as connectNats, type NatsConnection } from "@nats-io/transport-node";
import { strict as assert } from "node:assert";
import { CONTROL_PROTOCOL_VERSION, controlCall, CotalEndpoint, dmDurable, dmStream, LAUNCH_MATERIAL_ENV, mintLifecycleUid, presenceBucket, readLaunchMaterial, seedChannelRegistry, isReachable, type ControlEndpoint, type Presence } from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { opencodeConnector } from "../src/extension.js";
import { OPENCODE_UNLOADED } from "../src/startup.js";
import { resolve1xSession } from "../src/session-continuation.js";
import { activeSessionsOf, sessionRecordIdle } from "../src/native-idle.js";
import { bootPlugin, bootPlugin2, deliverPrompt, disposeInProcess, fakeOpenCode2Context } from "./_boot-plugin.js";
import { checkPlugin2Startup } from "./_plugin2-startup.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;

/** The live MeshAgent each booted seat constructed, captured by wrapping `start` (every seat
 *  calls it during boot, so `this` is the real agent). In-process seats only: the codex sleep
 *  smoke reaches the same registry over child IPC; this seat runs in this process. */
const builtAgents: MeshAgent[] = [];
{
  const started = MeshAgent.prototype.start;
  MeshAgent.prototype.start = function (this: MeshAgent, ...args: unknown[]): Promise<void> {
    if (!builtAgents.includes(this)) builtAgents.push(this);
    return (started as (...a: unknown[]) => Promise<void>).apply(this, args);
  };
}
const check = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${name}${extra !== undefined ? `: ${JSON.stringify(extra)}` : ""}`);
  }
};
const finish = (): void => {
  console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
};

const sendControl = (path: string, token: string, frame: Record<string, unknown>): Promise<Record<string, unknown>> =>
  controlCall({ path, token, version: CONTROL_PROTOCOL_VERSION }, frame, { timeoutMs: 3000, maxReplyBytes: 1 << 16 })
    .then((reply) => JSON.parse(reply) as Record<string, unknown>);

/** One proven exchange carrying a RAW body that is not JSON — the malformed-frame cell. The wire
 *  discipline is the exchange's own (hello, challenge, MAC'd request, MAC'd reply), re-implemented
 *  here because `clientExchange` serializes whatever it is handed and `controlCall` wraps it: only
 *  a hand-built body can be non-JSON. The MACs are the same transcript shape the exchange uses,
 *  computed with the endpoint's key, so the server accepts the frame as authenticated — and then
 *  has to answer a body its `JSON.parse` cannot read. */
const rawTuiFrame = (endpoint: ControlEndpoint, raw: string): Promise<{ ok?: boolean; reason?: string }> =>
  new Promise((resolve, reject) => {
    const mac = (role: "server" | "client" | "reply", nc: string, ns: string, body?: Buffer): string => {
      const h = createHmac("sha256", Buffer.from(endpoint.token, "utf8"));
      h.update(`cotal-control/${CONTROL_PROTOCOL_VERSION}\0${role}\0${nc}\0${ns}`, "utf8");
      if (body !== undefined) h.update("\0", "utf8").update(body);
      return h.digest("base64url");
    };
    const nc = randomBytes(32).toString("base64url");
    const socket = connect(endpoint.path);
    const timer = setTimeout(() => socket.destroy(new Error("raw frame timed out")), 5_000);
    const fail = (e: unknown): void => { clearTimeout(timer); socket.destroy(); reject(e instanceof Error ? e : new Error(String(e))); };
    socket.on("error", fail);
    let tail = Buffer.alloc(0);
    let ns: string | undefined;
    const onData = (chunk: Buffer): void => {
      tail = Buffer.concat([tail, chunk]);
      for (;;) {
        const nl = tail.indexOf(0x0a);
        if (nl < 0) return;
        const line = tail.subarray(0, nl);
        tail = tail.subarray(nl + 1);
        if (ns === undefined) {
          const challenge = JSON.parse(line.toString("utf8")) as { v: number; nonce: string; mac: string };
          if (challenge.mac !== mac("server", nc, challenge.nonce)) return fail(new Error("the server did not prove it holds the key"));
          ns = challenge.nonce;
          const body = Buffer.from(raw, "utf8");
          socket.write(`${mac("client", nc, ns, body)} ${raw}\n`);
          continue;
        }
        clearTimeout(timer);
        const reply = line.subarray(44).toString("utf8");
        socket.destroy();
        resolve(JSON.parse(reply) as { ok?: boolean; reason?: string });
        return;
      }
    };
    socket.on("data", onData);
    socket.on("connect", () => socket.write(`${JSON.stringify({ v: CONTROL_PROTOCOL_VERSION, nonce: nc })}\n`));
  });

// ── 1. the launch spec ────────────────────────────────────────────────────────────────────────
const ROOT = mkdtempSync(join(tmpdir(), "cotal-oc-quiesce-"));
const LIFECYCLE = mintLifecycleUid();
const statePath = (name: string, lifecycleUid: string = LIFECYCLE): string => join(ROOT, ".cotal", "opencode-sessions", `${name}-${lifecycleUid}.json`);
{
  check("the connector declares continuation, reopen and sleep support",
    opencodeConnector.supportsSessionContinuation === true &&
    opencodeConnector.supportsSessionReopen === true &&
    opencodeConnector.supportsSleep === true,
    {
      continuation: opencodeConnector.supportsSessionContinuation,
      reopen: opencodeConnector.supportsSessionReopen,
      sleep: opencodeConnector.supportsSleep,
    });

  const refusalFor = (extra: Record<string, unknown>): string | null => {
    try {
      opencodeConnector.buildLaunch({ space: "q", name: "seat", workspaceRoot: ROOT, events: false, ...extra } as never);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  const continued = opencodeConnector.buildLaunch({
    space: "q", name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, continueSession: "ses_recorded", events: false,
  } as never);
  check("a continued launch carries the session id on the env carrier, never argv",
    continued.env?.COTAL_OPENCODE_CONTINUE_SESSION === "ses_recorded" &&
    !("COTAL_OPENCODE_REOPEN_SESSION" in (continued.env ?? {})) &&
    !continued.args.some((a) => a.includes("ses_recorded")),
    continued.env?.COTAL_OPENCODE_CONTINUE_SESSION);

  const reopened = opencodeConnector.buildLaunch({
    space: "q", name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, reopenSession: "ses_recorded", events: false,
  } as never);
  check("a reopened launch carries the session id on its own env carrier",
    reopened.env?.COTAL_OPENCODE_REOPEN_SESSION === "ses_recorded" &&
    !("COTAL_OPENCODE_CONTINUE_SESSION" in (reopened.env ?? {})),
    reopened.env?.COTAL_OPENCODE_REOPEN_SESSION);

  check("a managed launch mints the lifecycle-keyed session state path and returns it",
    continued.sessionStatePath === statePath("Sleeper") && continued.env?.COTAL_OPENCODE_SESSION_STATE === continued.sessionStatePath,
    { spec: continued.sessionStatePath, env: continued.env?.COTAL_OPENCODE_SESSION_STATE, wanted: statePath("Sleeper") });

  check("continueSession and reopenSession together are refused",
    /mutually exclusive|one of/i.test(refusalFor({ continueSession: "a", reopenSession: "b" }) ?? ""), refusalFor({ continueSession: "a", reopenSession: "b" }));
  check("continueSession with resume is refused",
    refusalFor({ continueSession: "a", resume: "b" }) !== null, refusalFor({ continueSession: "a", resume: "b" }));
  check("reopenSession with resume is refused",
    refusalFor({ reopenSession: "a", resume: "b" }) !== null, refusalFor({ reopenSession: "a", resume: "b" }));
  check("an empty continueSession is refused", refusalFor({ continueSession: "  " }) !== null, refusalFor({ continueSession: "  " }));
  check("a control-character continueSession is refused",
    refusalFor({ continueSession: "ses\u0000x" }) !== null, refusalFor({ continueSession: "ses\u0000x" }));
  check("a continued launch with a boot prompt is refused, so a wake never re-runs the kickoff",
    /prompt/i.test(refusalFor({ continueSession: "a", prompt: "hi" }) ?? ""), refusalFor({ continueSession: "a", prompt: "hi" }));
  check("a reopened launch with a boot prompt is refused",
    refusalFor({ reopenSession: "a", prompt: "hi" }) !== null, refusalFor({ reopenSession: "a", prompt: "hi" }));

  // A stale state file is removed at buildLaunch: the new process must be the only writer, and a
  // reader between builds must not see a dead seat's session as current.
  writeFileSync(statePath("Sleeper"), `${JSON.stringify({ version: 1, sessionId: "stale", status: "quit" })}\n`);
  opencodeConnector.buildLaunch({
    space: "q", name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, continueSession: "ses_recorded", events: false,
  } as never);
  check("a stale session state file is removed at launch", !existsSync(statePath("Sleeper")), statePath("Sleeper"));

  // validateOnly writes nothing.
  writeFileSync(statePath("Sleeper"), "keep");
  opencodeConnector.buildLaunch({
    space: "q", name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, continueSession: "ses_recorded", events: false, validateOnly: true,
  } as never);
  check("a validateOnly launch keeps the existing state file", readFileSync(statePath("Sleeper"), "utf8") === "keep");

  const plain = opencodeConnector.buildLaunch({ space: "q", name: "Plain", workspaceRoot: ROOT, events: false } as never);
  check("a launch with no lifecycle uid mints no state path", plain.sessionStatePath === undefined && !("COTAL_OPENCODE_SESSION_STATE" in (plain.env ?? {})),
    { spec: plain.sessionStatePath, env: plain.env?.COTAL_OPENCODE_SESSION_STATE });
}

// ── 2. plugin 1.x: continuation, reopen, session state, control ops ────────────────────────────
const PORT = await freePort();
const servers = `nats://127.0.0.1:${PORT}`;
const space = "ocquiesce";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const nats = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
let releaseBroker = teardownOnSignal(nats, dir);
const auth = `Basic ${Buffer.from("opencode:test-secret").toString("base64")}`;

const RECORDED = "ses_recorded";
/** Every session the fake server created, every GET of a session by id, and every POST /session. */
const created: string[] = [];
const gets: string[] = [];
let postCount = 0;
const prompts: { session: string; text: string }[] = [];
const oc = createHttpServer((req, res) => {
  if (req.headers.authorization !== auth) {
    res.writeHead(401).end();
    return;
  }
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method === "GET" && req.url === "/session/status") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ [RECORDED]: { type: "idle" }, ...statusMap }));
      return;
    }
    const get = req.method === "GET" && req.url?.match(/^\/session\/([^/]+)$/);
    if (get) {
      gets.push(decodeURIComponent(get[1]));
      if (get[1] === RECORDED) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: RECORDED, title: "cotal:q:Sleeper" }));
        return;
      }
      res.writeHead(404).end();
      return;
    }
    if (req.method === "POST" && req.url === "/session") {
      postCount++;
      created.push(`ses_fresh_${created.length + 1}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: created[created.length - 1] }));
      return;
    }
    const prompt = req.url?.match(/^\/session\/([^/]+)\/prompt_async$/);
    if (req.method === "POST" && prompt) {
      const body = raw ? (JSON.parse(raw) as { parts?: { text?: string }[] }) : {};
      prompts.push({ session: decodeURIComponent(prompt[1]), text: (body.parts ?? []).map((p) => p.text ?? "").join("\n") });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");
const ocPort = (oc.address() as { port: number }).port;

type PluginHooks = Awaited<ReturnType<typeof bootPlugin>>;
type StatusEntry = { type: string };
/** The 1.x server's own status map, mutable by cells that grade the native busy refusal. */
const statusMap: Record<string, StatusEntry> = {};
const fire = (hooks: PluginHooks, event: unknown) => hooks.event!({ event } as never);
const clearPluginGuard = () => delete (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;

// The env this seat runs with, built through buildLaunch so the control endpoint is real. The
// broker URL rides the launch MATERIAL (buildLaunch puts `servers` there), never a direct
// COTAL_SERVERS: `readMaterial` refuses a material file together with direct material vars, so a
// direct COTAL_SERVERS here would make the plugin's own configFromEnv refuse at boot.
const launchEnv = (extra: Record<string, string>): Record<string, string> => {
  const spec = opencodeConnector.buildLaunch({
    space, name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, events: false, continueSession: RECORDED, servers,
  } as never) as { env?: Record<string, string>; control?: { path: string; token: string } };
  return {
    ...spec.env,
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${ocPort}`,
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: "test-secret",
    ...extra,
  };
};

let watcher: NatsConnection | undefined;
let jsm: JetStreamManager | undefined;
const SAVED_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ["COTAL_SPACE", "COTAL_NAME", "COTAL_ID", "COTAL_LIFECYCLE_UID", "COTAL_OPENCODE_SERVER_URL", "OPENCODE_SERVER_USERNAME", "OPENCODE_SERVER_PASSWORD", "COTAL_CONTROL_SOCKET", "COTAL_OPENCODE_SESSION_STATE", "COTAL_OPENCODE_CONTINUE_SESSION", "COTAL_OPENCODE_REOPEN_SESSION", LAUNCH_MATERIAL_ENV] as const;

async function findPresence(observer: JetStreamManager, id: string): Promise<(Presence & { seq: number }) | null> {
  const bucket = presenceBucket(space);
  const msg = await observer.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${id}` });
  return msg ? { ...msg.json<Presence>(), seq: msg.seq } : null;
}

async function presenceRecord(id: string): Promise<Presence & { seq: number }> {
  const record = await findPresence(jsm!, id);
  assert(record, `missing presence record for ${id}`);
  return record;
}

let sleeperHooks: PluginHooks | undefined;
let sleeperControl: { path: string; token: string } | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { general: { replay: false } } } });
  watcher = await connectNats({ servers });
  jsm = await jetstreamManager(watcher);

  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  const env = launchEnv({});
  for (const k of ENV_KEYS) { SAVED_ENV[k] = process.env[k]; if (env[k] !== undefined) process.env[k] = env[k]; }
  const material = readLaunchMaterial(process.env[LAUNCH_MATERIAL_ENV]!);
  sleeperControl = { path: env.COTAL_CONTROL_SOCKET!, token: material.controlKey! };
  process.env.COTAL_NAME = "Sleeper";
  process.env.COTAL_ID = "sleeper";

  clearPluginGuard();
  sleeperHooks = await bootPlugin();
  // Poll the SESSION-STATE FILE, not presence: sessionReady resolves after meshReady AND the
  // GET-then-adopt, and the state write is its last step before the handshake line. Presence
  // alone can be up before the session resolves, which raced the cells below.
  for (let i = 0; i < 100; i++) {
    if (existsSync(statePath("Sleeper"))) break;
    await sleep(100);
  }

  check("a continued 1.x launch reopens the recorded session id, creating none",
    gets.includes(RECORDED) && created.length === 0, { gets, created });

  const persisted = readFileSync(statePath("Sleeper"), "utf8");
  check("the 1.x plugin persists {version:1,sessionId,status:running} at session ready",
    JSON.parse(persisted).sessionId === RECORDED && JSON.parse(persisted).status === "running" && JSON.parse(persisted).version === 1,
    persisted);

  const sessionReply = await sendControl(sleeperControl.path, sleeperControl.token, { op: "session" });
  check("the 1.x control endpoint reports the exact session id",
    sessionReply.ok === true && sessionReply.sessionId === RECORDED, sessionReply);

  // A busy turn refuses quiesce without latching and without rewriting a prepared quit marker.
  const quitMarker = `${JSON.stringify({ version: 1, sessionId: RECORDED, status: "quit" })}\n`;
  await fire(sleeperHooks, { type: "session.status", properties: { sessionID: RECORDED, status: { type: "busy" } } });
  writeFileSync(statePath("Sleeper"), quitMarker);
  const busyQuiesce = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("a mid-turn 1.x quiesce returns { ok:false, reason }",
    busyQuiesce.ok === false && typeof busyQuiesce.reason === "string" && busyQuiesce.reason.length > 0, busyQuiesce);
  check("a refused mid-turn quiesce leaves the quit marker untouched",
    readFileSync(statePath("Sleeper"), "utf8") === quitMarker, readFileSync(statePath("Sleeper"), "utf8"));
  const busyPresence = await presenceRecord("local.sleeper");
  check("a refused mid-turn quiesce leaves the seat live (presence still moves on turn end)",
    busyPresence.status === "working" || busyPresence.status === "idle", busyPresence);
  await fire(sleeperHooks, { type: "session.idle", properties: { sessionID: RECORDED } });

  // A MISMATCHED continueSession id (the GET answers a DIFFERENT id than requested) is a refusal,
  // and it must not create anything either: the plugin's resolver refuses, the POST count stays 0.
  // The env is seeded with the MISMATCHED id, and the fake api answers that GET with a different
  // id — exactly a rewritten store — so `resolve1xSession` must throw its refusal.
  {
    const beforePosts = postCount;
    let refusal: string | undefined;
    process.env.COTAL_OPENCODE_CONTINUE_SESSION = "ses_mismatch";
    try {
      await resolve1xSession(
        async <T>(path: string) => {
          if (path.startsWith("/session/ses_mismatch")) return { id: RECORDED } as T;
          throw Object.assign(new Error("not found"), { status: 404 });
        },
        "cotal:q:Probe",
      );
    } catch (e) {
      refusal = (e as Error).message;
    } finally {
      delete process.env.COTAL_OPENCODE_CONTINUE_SESSION;
    }
    check("a mismatched 1.x continueSession id refuses and never POSTs",
      refusal !== undefined && /refusing/.test(refusal) && postCount === beforePosts,
      { refusal, postCount });
  }

  // The server's OWN /session/status map saying busy refuses quiesce too (the native idle check
  // runs after the local in-flight checks clear): the event-bus arm above feeds the connector's own
  // `busy`, this arm feeds the server the gate consults. Both must leave the gate down.
  statusMap[RECORDED] = { type: "busy" };
  const nativeBusy = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("a 1.x server-reported busy session refuses quiesce",
    nativeBusy.ok === false && typeof nativeBusy.reason === "string", nativeBusy);
  statusMap[RECORDED] = { type: "idle" };
  const nativeIdleAfter = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("the same server reporting idle lets the quiesce through",
    nativeIdleAfter.ok === true && nativeIdleAfter.sessionId === RECORDED, nativeIdleAfter);
  await sendControl(sleeperControl.path, sleeperControl.token, { op: "unquiesce" });

  // A subagent in the background is another busy session of the same server.
  {
    const sleepCheck = async () => (await sendControl(sleeperControl!.path, sleeperControl!.token, { op: "session", sleep: true })).sleep as Record<string, unknown> | undefined;
    statusMap.ses_child = { type: "busy" };
    const asked = await sleepCheck(), slept = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
    check("a 1.x subagent in the background refuses the sleep and its check",
      asked?.ok === false && asked.reason === "a background task is running" && slept.ok === false && slept.reason === asked.reason, { asked, slept });
    delete statusMap.ses_child;
    const free = await sleepCheck();
    check("a 1.x seat without one could sleep and has no work in the background", free?.ok === true && free.sessionId === RECORDED && free.background === "none", free);
    check("a sleep check leaves the 1.x gate down", builtAgents[0]?.quiesced === false);
  }

  // A HELD WORKFLOW TURN refuses quiesce: the gate's quiesceTurnRefusalReason reads the agent's
  // turn registry, so the cell holds a run turn in it the way the engine's own pull does (the same
  // direct-registry injection the codex sleep smoke uses, in-process here because this seat runs
  // in the smoke's own process). A refused quiesce must leave the gate down, the quit marker alone,
  // and the turn still held for unquiesce — never latched.
  {
    const quitNow = `${JSON.stringify({ version: 1, sessionId: RECORDED, status: "quit" })}\n`;
    writeFileSync(statePath("Sleeper"), quitNow);
    const workflow = (builtAgents[0] ?? builtAgents.at(-1)) as unknown as { activeTurns: Map<string, unknown> };
    const prior = workflow.activeTurns.get("oc-sleep-test");
    workflow.activeTurns.set("oc-sleep-test", { goalId: "oc-sleep-test", payload: "{}", acceptedAt: Date.now(), surfaced: true });
    try {
      const held = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
      check("a held 1.x workflow turn refuses quiesce without latching",
        held.ok === false && /holding workflow turn/.test(String(held.reason)) &&
          readFileSync(statePath("Sleeper"), "utf8") === quitNow,
        held);
      const stillHeld = workflow.activeTurns.get("oc-sleep-test");
      check("the refused quiesce leaves the held turn for unquiesce", stillHeld !== undefined, stillHeld);
    } finally {
      if (prior === undefined) workflow.activeTurns.delete("oc-sleep-test");
      else workflow.activeTurns.set("oc-sleep-test", prior);
    }
  }

  // An unknown reopenSession id fails the launch, creating no session: the session NEVER becomes
  // ready, the state file is never written, and the refusal is said out loud on the connector log
  // (launch.ts turns a session that never readies into a failed launch). A separate lifecycle uid
  // keeps its state file away from the sleeper's, and the guard swap restores the live arm.
  const beforeCreated = created.length;
  const beforePosts = postCount;
  const stderrOf: string[] = [];
  const savedStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrOf.push(String(chunk));
    return savedStderr(chunk);
  }) as typeof process.stderr.write;
  const savedExit = process.exit;
  process.exit = (() => undefined) as typeof process.exit;
  const savedHooks = (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;
  const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  delete (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;
  let reopenStateFile = "";
  try {
    const reopenLifecycle = mintLifecycleUid();
    const reopenSpec = opencodeConnector.buildLaunch({
      space, name: "Reopener", workspaceRoot: ROOT, lifecycleUid: reopenLifecycle, events: false, reopenSession: "ses_missing", servers,
    } as never);
    reopenStateFile = reopenSpec.sessionStatePath!;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, {
      COTAL_SPACE: space,
      COTAL_NAME: "Reopener",
      COTAL_ID: "reopener",
      COTAL_LIFECYCLE_UID: reopenLifecycle,
      COTAL_OPENCODE_SESSION_STATE: reopenSpec.sessionStatePath!,
      COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${ocPort}`,
      COTAL_CONTROL_SOCKET: reopenSpec.env!.COTAL_CONTROL_SOCKET,
      [LAUNCH_MATERIAL_ENV]: reopenSpec.env![LAUNCH_MATERIAL_ENV]!,
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: "test-secret",
    });
    process.env.COTAL_OPENCODE_REOPEN_SESSION = "ses_missing";
    await bootPlugin();
    await sleep(1500);
  } catch {
    /* the loud refusal is graded from the log and the never-ready session, not a throw */
  } finally {
    process.stderr.write = savedStderr;
    process.exit = savedExit;
  }
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks = savedHooks;
  check("an unknown reopenSession id fails the 1.x launch loud, creating no session",
    created.length === beforeCreated && !existsSync(reopenStateFile) && postCount === beforePosts &&
    stderrOf.some((l) => l.includes("ses_missing") && l.includes("refusing")),
    { created: created.slice(beforeCreated), log: stderrOf.join("").slice(-400), postCount });

  // An initial checkpoint write failure fails the boot: the state path is a DIRECTORY, so the
  // first `persistSessionState` at session ready throws, the seat refuses loud, and no
  // `[cotal-session]` handshake line ever announces a live un-checkpointed seat. A separate
  // lifecycle keeps it away from the sleeper's own file.
  {
    const failLifecycle = mintLifecycleUid();
    const failSpec = opencodeConnector.buildLaunch({
      space, name: "BadWrite", workspaceRoot: ROOT, lifecycleUid: failLifecycle, events: false, continueSession: RECORDED, servers,
    } as never);
    const failState = failSpec.sessionStatePath!;
    mkdirSync(failState, { recursive: true });
    const failStderr: string[] = [];
    const failWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      failStderr.push(String(chunk));
      return failWrite(chunk);
    }) as typeof process.stderr.write;
    const failExit = process.exit;
    process.exit = (() => undefined) as typeof process.exit;
    const failGuard = (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;
    delete (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;
    try {
      for (const k of ENV_KEYS) delete process.env[k];
      Object.assign(process.env, {
        COTAL_SPACE: space,
        COTAL_NAME: "BadWrite",
        COTAL_ID: "badwrite",
        COTAL_LIFECYCLE_UID: failLifecycle,
        COTAL_OPENCODE_SESSION_STATE: failState,
        COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${ocPort}`,
        COTAL_CONTROL_SOCKET: failSpec.env!.COTAL_CONTROL_SOCKET,
        [LAUNCH_MATERIAL_ENV]: failSpec.env![LAUNCH_MATERIAL_ENV]!,
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: "test-secret",
      });
      process.env.COTAL_OPENCODE_CONTINUE_SESSION = RECORDED;
      await bootPlugin();
      await sleep(1_200);
    } catch {
      /* graded from the log and the never-ready session, not a throw */
    } finally {
      process.stderr.write = failWrite;
      process.exit = failExit;
      (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks = failGuard;
      for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    check("a failed initial checkpoint write fails the 1.x boot without the session handshake",
      failStderr.some((l) => l.includes("session.create failed") || l.includes("session resolution failed")) &&
        !failStderr.some((l) => l.includes("[cotal-session]")),
      { log: failStderr.join("").slice(-400) });
  }

  // A failed session-state write refuses quiesce with the gate down: the state path is a directory.
  rmSync(statePath("Sleeper"), { force: true, recursive: true });
  mkdirSync(statePath("Sleeper"));
  const failedPersist = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("a failed 1.x session-state write returns { ok:false }",
    failedPersist.ok === false && typeof failedPersist.reason === "string", failedPersist);
  check("a failed session-state write leaves the seat answering and live",
    (await sendControl(sleeperControl.path, sleeperControl.token, { op: "session" })).sessionId === RECORDED);
  rmSync(statePath("Sleeper"), { recursive: true, force: true });
  writeFileSync(statePath("Sleeper"), `${JSON.stringify({ version: 1, sessionId: RECORDED, status: "running" })}\n`);

  // Idle quiesce: presence freezes, a DM stays unacked, across a reconnect.
  const atQuiesce = await presenceRecord("local.sleeper");
  const idleQuiesce = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("an idle 1.x quiesce returns { ok:true, sessionId }",
    idleQuiesce.ok === true && idleQuiesce.sessionId === RECORDED, idleQuiesce);
  check("the idle quiesce persisted the session id in the state file",
    JSON.parse(readFileSync(statePath("Sleeper"), "utf8")).sessionId === RECORDED);

  let nativeRefused = false;
  try {
    await sleeperHooks["chat.message"]?.({ sessionID: RECORDED } as never, { message: { model: {} }, parts: [] } as never);
  } catch (e) {
    nativeRefused = (e as Error).message.includes("asleep");
  }
  check("a native 1.x prompt is refused while the seat is quiesced", nativeRefused && prompts.length === 0);

  // Resolve the recipient like a peer would. The sleeping seat's record can expire, so grade
  // the lack of new writes rather than the survival of the old record.
  const sender = new CotalEndpoint({
    space,
    servers,
    card: { id: "quiesce_sender", name: "quiesce_sender", kind: "agent" },
    channels: [],
  });
  sender.on("error", () => undefined);
  await sender.start();
  const sleeperId = async (): Promise<string | undefined> => {
    for (let i = 0; i < 50; i++) {
      const found = sender.getRoster().find((p) => p.card.name === "Sleeper");
      if (found) return found.card.id;
      await sleep(100);
    }
    return undefined;
  };
  const recipient = await sleeperId();
  assert(recipient, "Sleeper never appeared in the sender roster");
  const durable = dmDurable("local", "sleeper", LIFECYCLE);
  await sender.unicast(recipient, "oc-dm-before-reconnect");
  await sleep(2_400);
  const beforeReconnect = await findPresence(jsm, recipient);
  const consumerBefore = await jsm.consumers.info(dmStream(space), durable);
  check("a quiesced 1.x seat writes no presence and surfaces no DM before reconnect",
    (beforeReconnect === null || beforeReconnect.seq === atQuiesce.seq) && prompts.length === 0 && consumerBefore.num_ack_pending === 1,
    { atQuiesce: atQuiesce.seq, beforeReconnect: beforeReconnect?.seq, prompts: prompts.length, ackPending: consumerBefore.num_ack_pending });

  // A second quiesce while gated is read-only: it must not rewrite the state file.
  const stateBeforeRetry = readFileSync(statePath("Sleeper"), "utf8");
  const mtimeBeforeRetry = statSync(statePath("Sleeper")).mtimeMs;
  const again = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("a repeated 1.x quiesce while gated is idempotent and read-only",
    again.ok === true && again.sessionId === RECORDED && readFileSync(statePath("Sleeper"), "utf8") === stateBeforeRetry &&
    statSync(statePath("Sleeper")).mtimeMs === mtimeBeforeRetry, again);

  // The File-backed DM stream survives a broker restart. Memory-backed presence does not
  // retain its records or revisions (SPEC §8), so grade presence on the new broker.
  nats.kill("SIGKILL");
  await once(nats, "exit");
  releaseBroker();
  const restartAt = Date.now();
  const natsAgain = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
  releaseBroker = teardownOnSignal(natsAgain, dir);
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 100, delayMs: 200 });
  await watcher.close();
  watcher = await connectNats({ servers, reconnect: false });
  jsm = await jetstreamManager(watcher);
  // Rebind a live peer to initialize the open space's transient bucket without waking the seat.
  await sender.reconnect();
  const bucket = await jsm.streams.info(`KV_${presenceBucket(space)}`);
  const peer = await presenceRecord(sender.card.id);
  const recoveredInfo = await jsm.streams.info(dmStream(space));
  const recoveredConsumer = await jsm.consumers.info(dmStream(space), durable);
  const restartedPresence = await findPresence(jsm, recipient);
  check("the restarted broker serves its JetStream assets to a fresh observer",
    bucket.config.storage === StorageType.Memory && bucket.config.max_age === 6_000 * 1e6 &&
    peer.card.id === sender.card.id && peer.ts >= restartAt &&
    recoveredInfo.state.messages >= 1 && recoveredConsumer.num_ack_pending === 1,
    { storage: bucket.config.storage, peer, messages: recoveredInfo.state.messages, ackPending: recoveredConsumer.num_ack_pending });
  await sender.unicast(recipient, "oc-dm-after-reconnect");
  await sleep(2_400);
  const afterReconnect = await findPresence(jsm, recipient);
  const consumerAfter = await jsm.consumers.info(dmStream(space), durable);
  console.log("BROKER_RESTART_PRE_WAKE", JSON.stringify({
    restartAt, bucket: bucket.config.name, storage: bucket.config.storage, ttlMs: bucket.config.max_age / 1e6, peer, atQuiesce,
    restartedPresence, afterReconnect, prompts: prompts.length, ackPending: consumerAfter.num_ack_pending,
  }));
  check("a quiesced 1.x seat stays silent across a real broker restart",
    restartedPresence === null && afterReconnect === null && prompts.length === 0 && consumerAfter.num_ack_pending === 2);

  const wakeAt = Date.now();
  const unquiesceReply = await sendControl(sleeperControl.path, sleeperControl.token, { op: "unquiesce" });
  check("1.x unquiesce returns { ok:true }", unquiesceReply.ok === true, unquiesceReply);
  const freshSeat = (record: Presence | null): boolean => record !== null && record.ts >= wakeAt &&
    record.card.id === recipient && record.lifecycleUid === LIFECYCLE && record.status !== "offline";
  let afterWake: Awaited<ReturnType<typeof findPresence>> = null;
  for (let i = 0; i < 50; i++) {
    afterWake = await findPresence(jsm, recipient);
    if (freshSeat(afterWake) && prompts.length > 0) break;
    await sleep(100);
  }
  console.log("BROKER_RESTART_POST_WAKE", JSON.stringify({ wakeAt, expectedLifecycleUid: LIFECYCLE, afterWake, prompts }));
  check("1.x unquiesce restores presence writes for the same lifecycle", freshSeat(afterWake));
  check("1.x unquiesce dispatches the held DMs into a turn",
    prompts.length === 1 && prompts[0]?.session === RECORDED &&
    prompts[0]?.text.includes("oc-dm-before-reconnect") && prompts[0]?.text.includes("oc-dm-after-reconnect"),
    prompts.map((p) => p.text));
  await fire(sleeperHooks, { type: "session.idle", properties: { sessionID: RECORDED } });
  await sender.stop().catch(() => undefined);

  // A 1.x `/new` session switch: the plugin adopts every top-level session created in its process,
  // and the checkpoint must follow it, because a crash after `/new` has to continue THE NEW id,
  // not the one the launch booted with. The crash itself is simulated the way the design frames it:
  // the state file keeps `status:"running"` (the process never wrote quit), and a later arm boots
  // a continued launch that resolves the recorded id from the fake store.
  const NEW_ID = "ses_after_new";
  await fire(sleeperHooks, { type: "session.created", properties: { info: { id: NEW_ID, parentID: undefined } } });
  for (let i = 0; i < 30; i++) {
    const written = readFileSync(statePath("Sleeper"), "utf8");
    if (JSON.parse(written).sessionId === NEW_ID) break;
    await sleep(100);
  }
  check("a 1.x /new switch updates the session-state checkpoint to the new id",
    JSON.parse(readFileSync(statePath("Sleeper"), "utf8")).sessionId === NEW_ID &&
      JSON.parse(readFileSync(statePath("Sleeper"), "utf8")).status === "running",
    readFileSync(statePath("Sleeper"), "utf8"));
  check("a 1.x /new switch keeps the same mesh session id (identity unchanged)",
    (await sendControl(sleeperControl.path, sleeperControl.token, { op: "session" })).sessionId === NEW_ID);
  // A quiesce against the new id still works, and its write carries the new id.
  const newQuiesce = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("an idle 1.x quiesce after /new persists the new id", newQuiesce.ok === true && newQuiesce.sessionId === NEW_ID, newQuiesce);
  await sendControl(sleeperControl.path, sleeperControl.token, { op: "unquiesce" });

  // "Crash": the file stays running with the new id, the control server is destroyed without the
  // quit write (a hard kill leaves nothing running to write it), and the crash-recovery reader —
  // the same `resolve1xSession` a successor launch runs — resolves the new id from the store.
  const closedPath = sleeperControl?.path;
  const closedToken = sleeperControl?.token;
  if (sleeperControl) rmSync(sleeperControl.path, { force: true });
  sleeperControl = undefined;
  const crashState = readFileSync(statePath("Sleeper"), "utf8");
  check("the simulated 1.x crash leaves the new id checkpointed as running",
    JSON.parse(crashState).sessionId === NEW_ID && JSON.parse(crashState).status === "running", crashState);
  const afterCrash = await (async () => {
    process.env.COTAL_OPENCODE_CONTINUE_SESSION = NEW_ID;
    try {
      return await resolve1xSession(
        async <T>(path: string) => {
          if (path === `/session/${NEW_ID}`) return { id: NEW_ID } as T;
          throw Object.assign(new Error("not found"), { status: 404 });
        },
        "cotal:q:Sleeper",
      );
    } finally {
      delete process.env.COTAL_OPENCODE_CONTINUE_SESSION;
    }
  })();
  check("the 1.x crash recovery continues the /new session id, not the booted one",
    afterCrash.id === NEW_ID && afterCrash.reason === "continued launch", afterCrash);
  // A fresh continued launch for the new id (the real successor shape) creates nothing.
  {
    const successor = opencodeConnector.buildLaunch({
      space, name: "Sleeper", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, events: false, continueSession: NEW_ID, servers,
    } as never);
    check("a continued 1.x launch for the post-/new id carries it on the env carrier",
      successor.env?.COTAL_OPENCODE_CONTINUE_SESSION === NEW_ID, successor.env?.COTAL_OPENCODE_CONTINUE_SESSION);
  }

  // A clean dispose persists status "quit".
  await disposeInProcess(sleeperHooks);
  const quitState = readFileSync(statePath("Sleeper"), "utf8");
  check("a clean 1.x dispose persists status quit",
    JSON.parse(quitState).sessionId === NEW_ID && JSON.parse(quitState).status === "quit", quitState);
  check("no quiesce can reach a 1.x seat after its control server closed",
    await sendControl(closedPath!, closedToken!, { op: "quiesce" }).then(
      () => false,
      () => true,
    ));
  sleeperHooks = undefined;
} catch (e) {
  check("the 1.x scenario ran to its end", false, (e as Error).message);
} finally {
  await disposeInProcess(sleeperHooks);
  for (const k of ENV_KEYS) {
    const prev = SAVED_ENV[k];
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
  await watcher?.close().catch(() => {});
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
}

// ── 3. plugin 2.x: continuation, reopen, control ops ───────────────────────────────────────────
{
  const PORT2 = await freePort();
  const servers2 = `nats://127.0.0.1:${PORT2}`;
  const space2 = "ocquiesce2";
  const RECORDED2 = "ses_recorded2";
  const dir2 = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const nats2 = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT2), "-sd", join(dir2, "js")], { stdio: "ignore" });
  const releaseBroker2 = teardownOnSignal(nats2, dir2);
  const auth2 = `Basic ${Buffer.from("opencode:test-secret-2").toString("base64")}`;
  const created2: string[] = [];
  const gets2: string[] = [];
  let postCount2 = 0;
  const prompts2: { session: string; text: string }[] = [];
  /** The REAL 2.4.3 idle shapes (core_agent's captured payloads, normalized): the active map and
   *  the Session.Info record, both mutable so cells can drive each of the three live states
   *  (idle-before / provider-held / settled) and the 2.0.20 shape (no time.busy, still active). */
  const active2: Record<string, { type: string }> = {};
  const info2: { data: { id: string; time: Record<string, number> } } = {
    data: { id: RECORDED2, time: { created: 0, updated: 0 } },
  };
  /** The server's list of background jobs. Without one it has no such route, as before OpenCode 2.4. */
  let jobs2: { kind: string; status: string; sessionID?: string }[] | undefined;
  /** The other sessions of the server, and the session each is a subagent of. */
  const others2: Record<string, string | undefined> = { ses2_child: RECORDED2, ses2_grandchild: "ses2_child", ses2_stranger: undefined };
  const jobReads2: string[] = [];
  /** When set, the Session.Info GET is held until the release fn runs (the shutdown-race cell). */
  let holdInfo2: ((res: import("node:http").ServerResponse) => void) | undefined;
  let heldInfo2: import("node:http").ServerResponse[] = [];
  const oc2 = createHttpServer((req, res) => {
    if (req.headers.authorization !== auth2) {
      res.writeHead(401).end();
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.startsWith("/api/experimental/job?") && jobs2) {
        jobReads2.push(req.url.slice(req.url.indexOf("?") + 1));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: jobs2 }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/session/active") {
        gets2.push("active");
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: active2 }));
        return;
      }
      const get = req.method === "GET" && req.url?.match(/^\/api\/session\/([^/]+)$/);
      if (get) {
        gets2.push(decodeURIComponent(get[1]));
        if (get[1] === RECORDED2) {
          if (holdInfo2) {
            heldInfo2.push(res);
            holdInfo2(res);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(info2));
          return;
        }
        if (get[1] in others2) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: get[1], parentID: others2[get[1]] } }));
          return;
        }
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/api/session") {
        postCount2++;
        created2.push(`ses2_fresh_${created2.length + 1}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: created2[created2.length - 1] } }));
        return;
      }
      const prompt = req.url?.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && prompt) {
        const body = raw ? (JSON.parse(raw) as { text?: string }) : {};
        prompts2.push({ session: decodeURIComponent(prompt[1]), text: body.text ?? "" });
        res.writeHead(204).end();
        deliverPrompt(decodeURIComponent(prompt[1]), body);
        return;
      }
      res.writeHead(404).end();
    });
  });
  oc2.listen(0, "127.0.0.1");
  await once(oc2, "listening");
  const ocPort2 = (oc2.address() as { port: number }).port;

  const clearSetupGuard = () => delete (globalThis as { __cotalOpencodeSetup?: unknown }).__cotalOpencodeSetup;
  let observer2: NatsConnection | undefined;
  let jsm2: JetStreamManager | undefined;
  let dispose2: (() => Promise<void>) | undefined;
  let control2: { path: string; token: string } | undefined;
  const state2 = join(ROOT, ".cotal", "opencode-sessions", `Sleeper2-${LIFECYCLE}.json`);
  try {
    await awaitBrokerReady(() => isReachable(servers2), { servers: servers2, attempts: 50, delayMs: 200 });
    await seedChannelRegistry({ servers: servers2, space: space2, file: { defaults: { replay: false }, channels: { general: { replay: false } } } });
    observer2 = await connectNats({ servers: servers2 });
    jsm2 = await jetstreamManager(observer2);

    for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
    const spec2 = opencodeConnector.buildLaunch({
      space: space2, name: "Sleeper2", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, events: false, continueSession: RECORDED2, servers: servers2,
    } as never) as { env?: Record<string, string>; control?: { path: string; token: string } };
    const env2 = {
      ...spec2.env,
      COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${ocPort2}`,
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: "test-secret-2",
    } as Record<string, string | undefined>;
    Object.assign(process.env, env2);
    const material2 = readLaunchMaterial(process.env[LAUNCH_MATERIAL_ENV]!);
    control2 = { path: env2.COTAL_CONTROL_SOCKET!, token: material2.controlKey! };

    clearSetupGuard();
    const ctx = fakeOpenCode2Context();
    dispose2 = (await bootPlugin2(ctx)) ?? (() => Promise.resolve());
    for (let i = 0; i < 100; i++) {
      try {
        const msg = await jsm2.streams.getMessage(`KV_cotal_presence_${space2}`, { last_by_subj: `$KV.cotal_presence_${space2}.local.sleeper2` });
        if (msg) break;
      } catch { /* wait */ }
      await sleep(100);
    }

    check("a continued 2.x launch reopens the recorded session id, creating none",
      gets2.includes(RECORDED2) && created2.length === 0 && postCount2 === 0, { gets2, created2, postCount2 });
    check("the 2.x plugin persists the session id in its state file",
      JSON.parse(readFileSync(state2, "utf8")).sessionId === RECORDED2 && JSON.parse(readFileSync(state2, "utf8")).status === "running",
      readFileSync(state2, "utf8"));

    const session2 = await sendControl(control2.path, control2.token, { op: "session" });
    check("the 2.x control endpoint reports the exact session id",
      session2.ok === true && session2.sessionId === RECORDED2, session2);

    // The classifier itself, against the three REAL 2.4.3 payloads (idle-before / provider-held /
    // settled) and the 2.0.20 shape: active-map membership is REQUIRED, and a missing time.busy
    // (2.0.20) never reads as idle while the session is active.
    check("the 2.x classifier reads the real 2.4.3 idle-before payload as idle",
      sessionRecordIdle(activeSessionsOf({ data: {} }), { data: { id: RECORDED2, time: { created: 0, updated: 0 } } }, RECORDED2) === true);
    check("the 2.x classifier reads the real 2.4.3 provider-held payload as busy",
      sessionRecordIdle(activeSessionsOf({ data: { [RECORDED2]: { type: "running" } } }), { data: { id: RECORDED2, time: { created: 0, updated: 1228, busy: 1234 } } }, RECORDED2) === false);
    check("the 2.x classifier reads the real 2.4.3 settled payload as idle",
      sessionRecordIdle(activeSessionsOf({ data: {} }), { data: { id: RECORDED2, time: { created: 0, updated: 1366, busy: 1234, idle: 1375 } } }, RECORDED2) === true);
    check("a 2.0.20-shaped busy session (active, no time.busy) refuses as busy",
      sessionRecordIdle(activeSessionsOf({ data: { [RECORDED2]: { type: "running" } } }), { data: { id: RECORDED2, time: { created: 0, updated: 0 } } }, RECORDED2) === false);
    check("a malformed active map never reads as idle",
      sessionRecordIdle(activeSessionsOf({ data: "not-a-map" }), { data: { id: RECORDED2, time: { created: 0, updated: 0 } } }, RECORDED2) === false);

    // A mid-execution refusal: feed an execution start, then quiesce. The seat's own execution
    // state (not the server) refuses here — the same first-order gate the 1.x arm grades.
    ctx.feed({ type: "session.execution.started", durable: { aggregateID: RECORDED2, seq: 1 }, data: { sessionID: RECORDED2 } });
    await sleep(200);
    const quit2 = `${JSON.stringify({ version: 1, sessionId: RECORDED2, status: "quit" })}\n`;
    writeFileSync(state2, quit2);
    const busy2 = await sendControl(control2.path, control2.token, { op: "quiesce" });
    check("a mid-execution 2.x quiesce returns { ok:false, reason }",
      busy2.ok === false && typeof busy2.reason === "string", busy2);
    check("a refused 2.x quiesce leaves the quit marker untouched",
      readFileSync(state2, "utf8") === quit2, readFileSync(state2, "utf8"));
    ctx.feed({ type: "session.execution.succeeded", durable: { aggregateID: RECORDED2, seq: 2 }, data: { sessionID: RECORDED2 } });
    await sleep(200);

    // The NATIVE 2.x busy refusal: the execution state is clear locally, so the gate goes to the
    // server — and the server's own active map says running. This is the false-idle defect the
    // classifier cells above pin: the gate must refuse here, not pass through to a latch.
    active2[RECORDED2] = { type: "running" };
    info2.data.time = { created: 0, updated: 1228, busy: 1234 };
    writeFileSync(state2, quit2);
    const nativeBusy2 = await sendControl(control2.path, control2.token, { op: "quiesce" });
    check("a 2.x server-reported active session refuses quiesce (the real 2.4.3 busy shape)",
      nativeBusy2.ok === false && typeof nativeBusy2.reason === "string", nativeBusy2);
    check("the refused native-busy quiesce leaves the quit marker untouched",
      readFileSync(state2, "utf8") === quit2, readFileSync(state2, "utf8"));

    // Settled: absent from the active map, both timestamps present, idle >= busy.
    delete active2[RECORDED2];
    info2.data.time = { created: 0, updated: 1366, busy: 1234, idle: 1375 };
    const sleepCheck2 = async () => (await sendControl(control2!.path, control2!.token, { op: "session", sleep: true })).sleep as Record<string, unknown> | undefined;
    check("a 2.x server without a job list leaves background work unknown", (await sleepCheck2())?.background === "unknown");
    for (const [kind, reason, sessionID] of [
      ["shell", "a background command is running", RECORDED2], ["subagent", "a background task is running", RECORDED2],
      // As OpenCode 2.4.3 and 2.6.7 list the command of a subagent whose turn has ended.
      ["shell", "a background command is running", "ses2_child"], ["shell", "a background command is running", "ses2_grandchild"],
    ] as const) {
      jobs2 = [{ kind: "shell", status: "completed", sessionID: RECORDED2 }, { kind, status: "running", sessionID }];
      const asked = await sleepCheck2(), slept = await sendControl(control2.path, control2.token, { op: "quiesce" });
      check(`a 2.x ${kind} that ${sessionID} left in the background refuses the sleep and its check`,
        asked?.ok === false && asked.reason === reason && slept.ok === false && slept.reason === reason && readFileSync(state2, "utf8") === quit2, { asked, slept });
    }
    for (const [what, sessionID, said] of [["of another session does not count", "ses2_stranger", "none"], ["without a session leaves it unknown", undefined, "unknown"]] as const) {
      jobs2 = [{ kind: "shell", status: "running", sessionID }];
      const asked = await sleepCheck2();
      check(`a 2.x job ${what}`, asked?.ok === true && asked.background === said, asked);
    }
    jobs2 = [{ kind: "shell", status: "completed", sessionID: RECORDED2 }];
    const free2 = await sleepCheck2();
    check("a 2.x seat whose jobs have ended could sleep and has no work in the background", free2?.ok === true && free2.sessionId === RECORDED2 && free2.background === "none", free2);
    check("the 2.x seat asks for the jobs of its session and of the session's subagents", jobReads2.length > 0 && jobReads2.every((query) => query === `sessionID=${RECORDED2}&descendants=true`), jobReads2);
    const idle2 = await sendControl(control2.path, control2.token, { op: "quiesce" });
    check("an idle 2.x quiesce returns { ok:true, sessionId }",
      idle2.ok === true && idle2.sessionId === RECORDED2, idle2);
    let native2 = false;
    try {
      await ctx.sessionHooks.get("prompt")?.({ sessionID: RECORDED2, prompt: { text: "typed while asleep" } } as never);
    } catch (e) {
      native2 = (e as Error).message.includes("asleep");
    }
    check("a native 2.x prompt is refused while the seat is quiesced", native2 && prompts2.length === 0);
    // The retry cell reads BEFORE it sends, so the assertion grades the gate's own read-only fast
    // path (the file the first quiesce wrote) rather than a file it just re-read after the fact.
    const stateBefore2 = readFileSync(state2, "utf8");
    const mtimeBefore2 = statSync(state2).mtimeMs;
    const retry2 = await sendControl(control2.path, control2.token, { op: "quiesce" });
    check("a repeated 2.x quiesce while gated is idempotent and read-only",
      retry2.ok === true && retry2.sessionId === RECORDED2 && readFileSync(state2, "utf8") === stateBefore2 &&
        statSync(state2).mtimeMs === mtimeBefore2, retry2);
    const un2 = await sendControl(control2.path, control2.token, { op: "unquiesce" });
    check("2.x unquiesce returns { ok:true }", un2.ok === true, un2);

    // THE SHUTDOWN-DURING-confirmIdle RACE (core_agent's exact repro ordering): hold the idle
    // Session.Info GET, start the quiesce, then run the REAL plugin disposal (which is what a
    // `{op:"shutdown"}` over this same socket triggers) and end the fixture event stream so
    // teardown settles its bounds and writes `status:"quit"` — the state is observed as quit on
    // disk BEFORE the held reply releases. Then the reply lands. The quiesce must answer
    // `{ok:false}` and the file must still say quit: a `stopping` sampled by value before the idle
    // check would latch the gate and rewrite "running" over the teardown's own marker.
    {
      await sendControl(control2.path, control2.token, { op: "unquiesce" }).catch(() => undefined);
      active2[RECORDED2] = { type: "running" };
      holdInfo2 = () => undefined; // park the reply; nothing answers until released below
      const raceQuiesce = sendControl(control2.path, control2.token, { op: "quiesce" });
      for (let i = 0; i < 50 && heldInfo2.length === 0; i++) await sleep(100);
      check("the shutdown race held the 2.x idle GET before disposal ran", heldInfo2.length > 0, { held: heldInfo2.length });
      const disposal = dispose2!();
      dispose2 = undefined;
      ctx.end();
      await disposal;
      const quitDuringRace = readFileSync(state2, "utf8");
      check("the 2.x teardown wrote quit while the idle reply was still held",
        JSON.parse(quitDuringRace).status === "quit", quitDuringRace);
      holdInfo2 = undefined;
      for (const res of heldInfo2) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(info2));
      }
      heldInfo2 = [];
      delete active2[RECORDED2];
      info2.data.time = { created: 0, updated: 1366, busy: 1234, idle: 1375 };
      const raced = await raceQuiesce;
      check("the shutdown race answers { ok:false } — the late idle reply cannot latch the gate",
        raced.ok === false, raced);
      check("the shutdown race leaves the teardown's quit on disk — never rewritten to running",
        JSON.parse(readFileSync(state2, "utf8")).status === "quit" &&
          JSON.parse(readFileSync(state2, "utf8")).sessionId === RECORDED2,
        readFileSync(state2, "utf8"));
    }
  } catch (e) {
    check("the 2.x scenario ran to its end", false, (e as Error).message);
  } finally {
    await dispose2?.();
    await observer2?.close().catch(() => {});
    nats2.kill("SIGKILL");
    oc2.close();
    await sleep(150);
    rmSync(dir2, { recursive: true, force: true });
    releaseBroker2();
  }

  // Startup and disposal run through the plugin entry point in a child that can really exit.
  {
    const PORT3 = await freePort();
    const servers3 = `nats://127.0.0.1:${PORT3}`;
    const dir3 = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    const nats3 = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT3), "-sd", join(dir3, "js")], { stdio: "ignore" });
    const releaseBroker3 = teardownOnSignal(nats3, dir3);
    try {
      await awaitBrokerReady(() => isReachable(servers3), { servers: servers3, attempts: 50, delayMs: 200 });
      await checkPlugin2Startup(check, { root: ROOT, lifecycle: LIFECYCLE, space: space2, servers: servers3 });
    } finally {
      nats3.kill("SIGKILL");
      await sleep(150);
      rmSync(dir3, { recursive: true, force: true });
      releaseBroker3();
    }
  }
}

// ── 4. TUI control: detach/reattach over the authenticated socket, per-session argv, malformed
//       frames, and the launcher's exit once its serve is gone while the viewer server is attached. ─
{
  const { mintTuiEndpoint, startTuiControl, publishTuiEndpoint, scrubTuiEndpoint, TUI_SOCKET_ENV, TUI_TOKEN_ENV } = await import("../src/tui-control.js");
  // Record the SESSION each spawned viewer was started with — the per-session argv cell grades
  // that a reattach for a different id builds the argv for THAT id, not the boot-time one.
  const argvSessions: string[] = [];
  const endpoint = mintTuiEndpoint();
  const unexpected: Array<() => void> = [];
  let stopping = false;
  const tui = startTuiControl({
    endpoint,
    argv: (session) => {
      argvSessions.push(session);
      return [process.execPath, ["-e", "process.exit(0)"]] as never;
    },
    env: {},
    onUnexpectedExit: () => void unexpected.push(() => undefined),
    stopping: () => stopping,
  });
  try {
    check("the TUI control socket directory is user-only (mkSecretDir, not a bare mkdir)",
      existsSync(endpoint.path) && (statSync(join(endpoint.path, "..")).mode & 0o077) === 0,
      { mode: statSync(join(endpoint.path, "..")).mode.toString(8) });

    // Attach for session A, then detach: the reattach for session B must spawn B's argv.
    tui.attach("ses_tui_a");
    await sleep(300);
    const detachA = await tui.detach();
    check("a TUI detach reaps the viewer and resolves true", detachA === true, detachA);
    tui.attach("ses_tui_b");
    await sleep(300);
    check("a reattach builds the argv for the session it was asked to open",
      argvSessions.includes("ses_tui_a") && argvSessions.includes("ses_tui_b"), argvSessions);
    await tui.detach();

    // The same ops over the REAL authenticated socket, the way the plugin drives them.
    tui.attach("ses_tui_c");
    await sleep(300);
    const replyDetach = await controlCall(endpoint, { op: "detach" }, { timeoutMs: 5_000, maxReplyBytes: 4_096 }).then(JSON.parse) as { ok?: boolean };
    check("detach over the authenticated TUI socket answers ok", replyDetach.ok === true, replyDetach);
    const replyAttach = await controlCall(endpoint, { op: "attach", session: "ses_tui_c" }, { timeoutMs: 5_000, maxReplyBytes: 4_096 }).then(JSON.parse) as { ok?: boolean };
    check("attach over the authenticated TUI socket answers ok", replyAttach.ok === true, replyAttach);
    await tui.detach();

    // A malformed frame is answered as a refusal, not a crash: the exchange is proven, the body
    // is not JSON. controlCall always sends valid JSON, so this speaks the raw exchange with a
    // body of plain text — the same `clientExchange` controlCall itself runs, one line under.
    const malformed = await rawTuiFrame(endpoint, "this is not json");
    check("a malformed TUI control frame is answered as a refusal (never a launcher crash)",
      malformed.ok === false && /malformed TUI control frame/.test(String(malformed.reason)), malformed);
    const stillAlive = await controlCall(endpoint, { op: "detach" }, { timeoutMs: 5_000, maxReplyBytes: 4_096 }).then(JSON.parse) as { ok?: boolean };
    check("the TUI control server still answers after the malformed frame", stillAlive.ok === true, stillAlive);

    // An attach while stopping answers a refusal (a seat going down never restarts its viewer).
    stopping = true;
    const refusedAttach = await controlCall(endpoint, { op: "attach", session: "ses_tui_d" }, { timeoutMs: 5_000, maxReplyBytes: 4_096 }).then(JSON.parse) as { ok?: boolean; reason?: string };
    check("an attach while the launcher is stopping is refused",
      refusedAttach.ok === false && typeof refusedAttach.reason === "string", refusedAttach);
    stopping = false;

    // The env pair publishes and scrubs as a pair.
    const envProbed: NodeJS.ProcessEnv = {};
    publishTuiEndpoint(envProbed, endpoint);
    check("publishTuiEndpoint puts the socket and token on the env",
      envProbed[TUI_SOCKET_ENV] === endpoint.path && envProbed[TUI_TOKEN_ENV] === endpoint.token, envProbed);
    scrubTuiEndpoint(envProbed);
    check("scrubTuiEndpoint removes both halves of the pair",
      !(TUI_SOCKET_ENV in envProbed) && !(TUI_TOKEN_ENV in envProbed), envProbed);
  } finally {
    tui.close();
  }

  // The LAUNCHER exit cell: a serve that exits while the viewer control server is attached must
  // end the launcher process — the earlier code returned with the control server still listening,
  // which hung launch.ts forever. The serve here is a stub `opencode` (COTAL_OPENCODE_BIN) that
  // prints the handshake line and exits; the launcher is the real dist/serve path driven as a
  // child. It needs the built dist tree, so this cell runs only when dist/serve.js exists.
  const serveDist = new URL("../dist/serve.js", import.meta.url);
  if (existsSync(serveDist)) {
    const root = mkdtempSync(join(tmpdir(), "cotal-oc-tui-launch-"));
    const stubBin = join(root, "opencode-stub");
    const viewerStarted = join(root, "viewer-started");
    writeFileSync(stubBin, `#!/bin/sh
case "$1" in
  --version) echo 1.0.0 ;;
  serve)
    echo "[cotal-session] ses_launch_exit" >&2
    for i in $(seq 1 200); do
      [ -f "$OC_TEST_VIEWER_STARTED" ] && { echo "[cotal-connector] ${OPENCODE_UNLOADED}" >&2; exit 23; }
      sleep 0.05
    done
    exit 24 ;;
  attach) touch "$OC_TEST_VIEWER_STARTED"; exec sleep 15 ;;
  *) exit 25 ;;
esac
`, { mode: 0o700 });
    const stubPort = await freePort();
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    const child = spawn(process.execPath, [serveDist.pathname], {
      env: {
        ...cleanEnv,
        COTAL_NAME: "launch-exit",
        COTAL_SERVE_HEADLESS: "0",
        COTAL_OPENCODE_BIN: stubBin,
        COTAL_OPENCODE_HOME: root,
        COTAL_OPENCODE_PORT: String(stubPort),
        OC_TEST_VIEWER_STARTED: viewerStarted,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let diagnostic = "";
    child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      diagnostic = (diagnostic + text).slice(-4096);
    });
    const result = await Promise.race([once(child, "exit"), sleep(20_000).then(() => null)]);
    check("the launcher exits after its serve ends while a viewer control server is attached",
      existsSync(viewerStarted) && result?.[0] === 23, {
        viewerStarted: existsSync(viewerStarted), code: result?.[0],
        diagnostic: diagnostic.split("\n").find((line) => /^(?:\S*Error:|\[cotal-connector\])/.test(line)),
      });
    const bootDir = join(root, ".cotal", "opencode-boot");
    const endings = [diagnostic, ...readdirSync(bootDir).map((f) => readFileSync(join(bootDir, f), "utf8"))].map((text) => text.trimEnd().split("\n").at(-1));
    check("the launcher's last line and the boot log's say why the serve behind a viewer ended",
      endings.length === 2 && endings.every((line) => line === `[cotal-connector] OpenCode ended after its Cotal session was ready (code 23): ${OPENCODE_UNLOADED}.`), endings);
    if (!result) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    rmSync(root, { recursive: true, force: true });
  }
}

finish();

// Uncaught setup errors must fail the suite loudly rather than exit 0 with zero cells.
process.on("unhandledRejection", (e: Error) => {
  console.error("  ✗ unhandled rejection:", e.message);
  process.exit(1);
});

// The suite's own teardown, awaited, then a hard exit: a booted plugin holds open handles (its
// MeshAgent, its timers) that no natural drain releases, so the process would hang after the
// sentinel. Same exit discipline as events2.smoke.ts.
try {
  await finallyTeardown();
} catch {
  /* the sentinel has already said what passed */
}
process.exit(failed === 0 ? 0 : 1);

async function finallyTeardown(): Promise<void> {
  // Declared last so the broker stays up through the whole suite; guards are best-effort.
  releaseBroker();
  oc.close();
  await sleep(150);
  rmSync(dir, { recursive: true, force: true });
  rmSync(ROOT, { recursive: true, force: true });
}
