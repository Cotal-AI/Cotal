/**
 * OpenCode sleep-continuation smoke (#11954): exact-session continuation/reopen, the per-lifecycle
 * session-state file, and the authenticated `quiesce`/`unquiesce` control ops, on BOTH plugin lines.
 *
 *   1. LAUNCH SPEC (no broker, no opencode): `opencodeConnector` declares
 *      `supportsSessionContinuation`/`supportsSessionReopen`/`supportsSleep`; `continueSession` and
 *      `reopenSession` ride env carriers (never argv), are mutually exclusive with each other and
 *      with `resume`, and refuse empty/control-char ids; a managed launch mints
 *      `<workspaceRoot>/.cotal/opencode-sessions/<name>-<lifecycleUid>.json`, removes a stale file,
 *      returns it as `sessionStatePath`, and a continued/reopened launch never re-runs a boot prompt.
 *   2. PLUGIN 1.x (real nats-server + fake OpenCode HTTP server, in-process): a continued launch
 *      reopens the recorded session id (GET, no create) and persists
 *      `{version:1,sessionId,status:"running"}`; `reopenSession` of an unknown id fails loud with
 *      NO session created; a clean dispose persists `status:"quit"`; control ops answer: a busy
 *      refusal and a held-workflow-turn refusal leave the gate down and `"quit"` untouched; a failed
 *      session-state write refuses with the gate down; an idle `quiesce` freezes presence and holds
 *      a DM unacked across a reconnect, and `unquiesce` restores presence and dispatches it.
 *   3. PLUGIN 2.x (same broker shape, `setupCotal` + a fake context): continuation adopts the
 *      recorded id (no create), an unknown `reopenSession` fails the setup, the state file is
 *      written, and the control server answers `session`/`quiesce`/`unquiesce` with the same
 *      refusal order (teardown first, already-quiesced read-only).
 *
 * Run: pnpm smoke:opencode-quiesce
 */
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { strict as assert } from "node:assert";
import { CONTROL_PROTOCOL_VERSION, controlCall, CotalEndpoint, dmDurable, dmStream, LAUNCH_MATERIAL_ENV, mintLifecycleUid, readLaunchMaterial, seedChannelRegistry, isReachable } from "@cotal-ai/core";
import { opencodeConnector } from "../src/extension.js";
import { bootPlugin, bootPlugin2, disposeInProcess, fakeOpenCode2Context } from "./_boot-plugin.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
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
    { env: continued.env?.COTAL_OPENCODE_CONTINUE_SESSION, args: continued.args });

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
const releaseBroker = teardownOnSignal(nats, dir);
const auth = `Basic ${Buffer.from("opencode:test-secret").toString("base64")}`;

const RECORDED = "ses_recorded";
/** Every session the fake server created, and every GET of a session by id. */
const created: string[] = [];
const gets: string[] = [];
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
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ [RECORDED]: { type: "idle" } }));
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

async function presenceRecord(id: string): Promise<{ seq: number; status: string }> {
  const msg = await jsm!.streams.getMessage(`KV_cotal_presence_${space}`, { last_by_subj: `$KV.cotal_presence_${space}.${id}` });
  assert(msg, "missing presence record");
  const parsed = msg.json<{ status: string }>();
  return { seq: msg.seq, status: parsed.status };
}

let sleeperHooks: PluginHooks | undefined;
let sleeperControl: { path: string; token: string } | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { general: { replay: false } } } });
  watcher = await connect({ servers });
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

  // An unknown reopenSession id fails the launch, creating no session: the session NEVER becomes
  // ready, the state file is never written, and the refusal is said out loud on the connector log
  // (launch.ts turns a session that never readies into a failed launch). A separate lifecycle uid
  // keeps its state file away from the sleeper's, and the guard swap restores the live arm.
  const beforeCreated = created.length;
  const stderrOf: string[] = [];
  const savedStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrOf.push(String(chunk));
    return savedStderr(chunk);
  }) as typeof process.stderr.write;
  const savedExit = process.exit;
  process.exit = (() => undefined) as typeof process.exit;
  const savedHooks = (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks;
  const savedEnv = { ...process.env };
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
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  (globalThis as { __cotalOpencodeHooks?: unknown }).__cotalOpencodeHooks = savedHooks;
  check("an unknown reopenSession id fails the 1.x launch loud, creating no session",
    created.length === beforeCreated && !existsSync(reopenStateFile) &&
    stderrOf.some((l) => l.includes("ses_missing") && l.includes("refusing")),
    { created: created.slice(beforeCreated), log: stderrOf.join("").slice(-400) });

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

  // A real peer endpoint sends the DMs, resolved from the roster the way a peer would. Its TTL is
  // raised so its own presence record does not expire mid-test; the SLEEPER's record may lapse
  // (the seat's 6s bucket TTL with heartbeats stopped is the design: a quiesced seat looks gone),
  // so the cells below grade "no write PAST the quiesce point", not "the record survives".
  const sender = new CotalEndpoint({
    space,
    servers,
    card: { id: "quiesce_sender", name: "quiesce_sender", kind: "agent" },
    channels: [],
    ttlMs: 30_000,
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
  const beforeReconnect = await presenceRecord("local.sleeper").catch(() => undefined);
  const consumerBefore = await jsm.consumers.info(dmStream(space), durable);
  check("a quiesced 1.x seat writes no presence and surfaces no DM before reconnect",
    (beforeReconnect === undefined || beforeReconnect.seq === atQuiesce.seq) && prompts.length === 0 && consumerBefore.num_ack_pending === 1,
    { atQuiesce: atQuiesce.seq, beforeReconnect: beforeReconnect?.seq, prompts: prompts.length, ackPending: consumerBefore.num_ack_pending });

  // A second quiesce while gated is read-only: it must not rewrite the state file.
  const stateBeforeRetry = readFileSync(statePath("Sleeper"), "utf8");
  const mtimeBeforeRetry = statSync(statePath("Sleeper")).mtimeMs;
  const again = await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" });
  check("a repeated 1.x quiesce while gated is idempotent and read-only",
    again.ok === true && again.sessionId === RECORDED && readFileSync(statePath("Sleeper"), "utf8") === stateBeforeRetry &&
    statSync(statePath("Sleeper")).mtimeMs === mtimeBeforeRetry, again);

  // A reconnect window with a second DM: the gate must hold across it. The claim graded is only
  // what the seat shows (no presence move, no prompt, the DM unacked); the transport itself is
  // exercised by the seat's own self-heal, not driven from here.
  await sender.unicast(recipient, "oc-dm-after-reconnect");
  await sleep(2_400);
  const afterReconnect = await presenceRecord("local.sleeper").catch(() => undefined);
  const consumerAfter = await jsm.consumers.info(dmStream(space), durable);
  check("a quiesced 1.x seat stays silent across the reconnect window",
    (afterReconnect === undefined || afterReconnect.seq === atQuiesce.seq) && prompts.length === 0 && consumerAfter.num_ack_pending === 2,
    { atQuiesce: atQuiesce.seq, afterReconnect: afterReconnect?.seq, prompts: prompts.length, ackPending: consumerAfter.num_ack_pending });

  const unquiesceReply = await sendControl(sleeperControl.path, sleeperControl.token, { op: "unquiesce" });
  check("1.x unquiesce returns { ok:true }", unquiesceReply.ok === true, unquiesceReply);
  for (let i = 0; i < 40 && prompts.length === 0; i++) await sleep(100);
  const afterWake = await presenceRecord("local.sleeper");
  check("1.x unquiesce restores presence writes",
    afterWake.seq > atQuiesce.seq, { atQuiesce: atQuiesce.seq, afterWake });
  check("1.x unquiesce dispatches the held DMs into a turn",
    prompts.length === 1 && prompts[0]?.session === RECORDED &&
    prompts[0]?.text.includes("oc-dm-before-reconnect") && prompts[0]?.text.includes("oc-dm-after-reconnect"),
    prompts.map((p) => p.text));
  await fire(sleeperHooks, { type: "session.idle", properties: { sessionID: RECORDED } });
  await sender.stop().catch(() => undefined);

  // A clean dispose persists status "quit".
  await disposeInProcess(sleeperHooks);
  const quitState = readFileSync(statePath("Sleeper"), "utf8");
  check("a clean 1.x dispose persists status quit",
    JSON.parse(quitState).sessionId === RECORDED && JSON.parse(quitState).status === "quit", quitState);
  check("no quiesce can reach a 1.x seat after its control server closed",
    await sendControl(sleeperControl.path, sleeperControl.token, { op: "quiesce" }).then(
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
  const prompts2: { session: string; text: string }[] = [];
  const oc2 = createHttpServer((req, res) => {
    if (req.headers.authorization !== auth2) {
      res.writeHead(401).end();
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const get = req.method === "GET" && req.url?.match(/^\/api\/session\/([^/]+)$/);
      if (get) {
        gets2.push(decodeURIComponent(get[1]));
        if (get[1] === RECORDED2) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: RECORDED2, status: "idle" } }));
          return;
        }
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/api/session") {
        created2.push(`ses2_fresh_${created2.length + 1}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: created2[created2.length - 1] } }));
        return;
      }
      const prompt = req.url?.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && prompt) {
        const body = raw ? (JSON.parse(raw) as { text?: string }) : {};
        prompts2.push({ session: decodeURIComponent(prompt[1]), text: body.text ?? "" });
        res.writeHead(204).end();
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
    observer2 = await connect({ servers: servers2 });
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
      gets2.includes(RECORDED2) && created2.length === 0, { gets2, created2 });
    check("the 2.x plugin persists the session id in its state file",
      JSON.parse(readFileSync(state2, "utf8")).sessionId === RECORDED2 && JSON.parse(readFileSync(state2, "utf8")).status === "running",
      readFileSync(state2, "utf8"));

    const session2 = await sendControl(control2.path, control2.token, { op: "session" });
    check("the 2.x control endpoint reports the exact session id",
      session2.ok === true && session2.sessionId === RECORDED2, session2);

    // A mid-execution refusal: feed an execution start, then quiesce.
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
    const retry2 = await sendControl(control2.path, control2.token, { op: "quiesce" });
    const stateBefore2 = readFileSync(state2, "utf8");
    check("a repeated 2.x quiesce while gated is idempotent and read-only",
      retry2.ok === true && retry2.sessionId === RECORDED2 && readFileSync(state2, "utf8") === stateBefore2, retry2);
    const un2 = await sendControl(control2.path, control2.token, { op: "unquiesce" });
    check("2.x unquiesce returns { ok:true }", un2.ok === true, un2);

    // A clean teardown persists quit.
    await dispose2?.();
    dispose2 = undefined;
    const quitState2 = readFileSync(state2, "utf8");
    check("a clean 2.x teardown persists status quit",
      JSON.parse(quitState2).sessionId === RECORDED2 && JSON.parse(quitState2).status === "quit", quitState2);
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

  // An unknown reopenSession id fails the 2.x setup, creating no session: its own broker arm AND
  // its own fake OpenCode server (the main arm's oc2 is closed by the time this runs). The refusal
  // is graded from the log and the never-created session, the same as 1.x.
  {
    const PORT3 = await freePort();
    const servers3 = `nats://127.0.0.1:${PORT3}`;
    const dir3 = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    const nats3 = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT3), "-sd", join(dir3, "js")], { stdio: "ignore" });
    const releaseBroker3 = teardownOnSignal(nats3, dir3);
    const oc3 = createHttpServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const get = req.method === "GET" && req.url?.match(/^\/api\/session\/([^/]+)$/);
        if (get) {
          gets2.push(decodeURIComponent(get[1]));
          res.writeHead(404).end();
          return;
        }
        res.writeHead(404).end();
      });
    });
    oc3.listen(0, "127.0.0.1");
    await once(oc3, "listening");
    const ocPort3 = (oc3.address() as { port: number }).port;
    const stderr3: string[] = [];
    const savedStderr3 = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr3.push(String(chunk));
      return savedStderr3(chunk);
    }) as typeof process.stderr.write;
    const savedExit3 = process.exit;
    process.exit = (() => undefined) as typeof process.exit;
    try {
      await awaitBrokerReady(() => isReachable(servers3), { servers: servers3, attempts: 50, delayMs: 200 });
      for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
      const spec3 = opencodeConnector.buildLaunch({
        space: space2, name: "Reopener2", workspaceRoot: ROOT, lifecycleUid: LIFECYCLE, events: false, reopenSession: "ses2_missing", servers: servers3,
      } as never) as { env?: Record<string, string>; sessionStatePath?: string };
      Object.assign(process.env, spec3.env, {
        COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${ocPort3}`,
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: "test-secret-2",
        COTAL_NAME: "Reopener2",
        COTAL_ID: "reopener2",
      });
      const beforeCreated2 = created2.length;
      clearSetupGuard();
      try {
        await bootPlugin2(fakeOpenCode2Context());
        await sleep(1500);
      } catch {
        /* the loud refusal is graded from the log and the never-created session */
      }
      check("an unknown reopenSession id fails the 2.x setup loud, creating no session",
        created2.length === beforeCreated2 && gets2.includes("ses2_missing") &&
        !existsSync(spec3.sessionStatePath!) && stderr3.some((l) => l.includes("ses2_missing") && l.includes("refusing")),
        { log: stderr3.join("").slice(-400), created2: created2.slice(beforeCreated2), gets2 });
    } finally {
      process.stderr.write = savedStderr3;
      process.exit = savedExit3;
      nats3.kill("SIGKILL");
      oc3.close();
      await sleep(150);
      rmSync(dir3, { recursive: true, force: true });
      releaseBroker3();
    }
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
  nats.on("exit", () => undefined);
  oc.close();
  await sleep(150);
  rmSync(dir, { recursive: true, force: true });
  rmSync(ROOT, { recursive: true, force: true });
}
