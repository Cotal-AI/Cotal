import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough, Readable } from "node:stream";
import { loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { spawn as spawnPty } from "@lydell/node-pty";
import { registry, type Command } from "@cotal-ai/core";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { isCommandFailure, recordMesh, shellPath, type ConversationSignOut } from "@cotal-ai/workspace";
import { logoutReviewViaDaemon, logoutViaDaemon, serviceViaDaemon } from "../daemon/client.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { runDesktopBridge } from "../daemon/desktop.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { pendingLogoutCleanups } from "../daemon/logout-cleanup.js";
import "../daemon/logout-entry.js";
import { readStoppedDaemonLogoutReview, runStoppedDaemonLogout } from "../daemon/logout-computer.js";
import { AgentsStillRun } from "../daemon/left-agents.js";
import { createHostedManagers } from "../daemon/manager.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";
import { listenUnixManager } from "../daemon/manager-host-unix.js";
import { processBirth } from "../daemon/lifetime.js";
import { managerLogin } from "../daemon/manager-withdrawal.js";
import { serveDaemon, type ServerCounters } from "../daemon/server.js";
import { startupRecoveryParkedReceiptFile } from "../daemon/startup-recovery.js";
import { unitReceiptFile } from "../daemon/install-receipt.js";
import { serviceToStop } from "../daemon/service-stop.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { routeRequests } from "../daemon/worker-owner.js";
import { DAEMON_OWNER_PROTOCOLS, workerRequestMutates, type WorkerRequest } from "../daemon/worker-protocol.js";
import { DISCONNECT_REVIEW_UNREADABLE, parseRequest, type DaemonResponse, type DaemonStatus, type HostedAgent, type HostedAgents, type LogoutReview, type ReviewedLogout } from "../daemon/protocol.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, smokeTelemetryOff, { COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" });

const idp = "http://127.0.0.1:1/api/auth";
const observedAt = "2026-12-23T00:00:00.000Z";
function agent(lifecycleUid: string): HostedAgent {
  return { name: "helper", application: "claude", cwd: "/fixture/private", lifecycleUid, startedAt: observedAt, state: "running" };
}

function consent({ idp, mode, account, spaces }: LogoutReview) {
  return { idp, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) };
}

function deferred() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function fixture(initial: [string, HostedAgent[] | null][], use: (f: Awaited<ReturnType<typeof startFixture>>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "dr-"));
  const previous = { ...process.env };
  try {
    const f = await startFixture(root, initial);
    try { await use(f); } finally { await f.close(); }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    rmSync(root, { recursive: true, force: true });
  }
}

async function startFixture(root: string, initial: [string, HostedAgent[] | null][]) {
  const home = join(root, "home");
  const runtime = join(root, "rt");
  mkdirSync(home, { mode: 0o700 }); mkdirSync(runtime, { mode: 0o700 });
  Object.assign(process.env, { HOME: root, XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: home, XDG_RUNTIME_DIR: runtime });
  const paths = daemonPaths();
  const setAccount = (sub: string) => saveIdpSession(home, idp, { sub, token: "fixture-session", expiresAt: 2_000_000_000 });
  setAccount("initial-owner");
  const spaces = new Map(initial);
  const effects = { stops: 0, disconnects: 0, requests: 0, reviews: 0 };
  const hooks: { preflight?: () => Promise<void>; managers?: () => Promise<string[]>; reviewed?: (review: LogoutReview) => void; disconnect?: (local: boolean) => { registrationMayStay: true } | void; old?: "UNKNOWN_OP" | "UNKNOWN_FIELD"; sent?: ReviewedLogout; inventory?: () => Promise<void>; disconnectReview?: () => void; damage?: (review: Record<string, unknown>) => Record<string, unknown> } = {};
  /** Change the space's list on its way out, in the answer and in a refusal alike. */
  const damaged = (frame: DaemonResponse): DaemonResponse => {
    const copy = structuredClone(frame) as { result?: Record<string, unknown>; error?: { review?: Record<string, unknown> } };
    if (hooks.damage && copy.result?.kind === "service-disconnect-review") copy.result = hooks.damage(copy.result);
    if (hooks.damage && copy.error?.review) copy.error.review = hooks.damage(copy.error.review);
    return copy as unknown as DaemonResponse;
  };
  const counters: ServerCounters = {
    accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0,
    loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0,
    serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0,
  };
  let dispatchUnknown!: () => Promise<DaemonResponse>;
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {}, worker: async (opts, machineHome, services, notifyStatusWatchers) => {
    const inner = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
      opts, machineHome, services, counters, notifyStatusWatchers, diskFull: createDiskFullState(notifyStatusWatchers),
      createManagers(...args) {
        const base = createHostedManagers(...args);
        return { ...base,
          managerSpaces: async () => hooks.managers ? hooks.managers() : [...spaces.keys()],
          status: space => spaces.has(space) ? { space, state: "answering", restarts: 0 } : base.status(space),
          hasLiveChild: space => spaces.has(space),
          agents: async () => { await hooks.inventory?.(); return [...spaces].map(([space, agents]): HostedAgents => agents === null
            ? { space, state: "unreadable", observedAt, message: "unavailable" }
            : { space, state: "read", observedAt, agents }); },
          preflightDisconnect: async () => { await hooks.preflight?.(); },
          async disconnect(space, options) {
            const left = hooks.disconnect?.(options?.local === true);
            effects.disconnects++;
            effects.stops += spaces.get(space)?.length ?? 0;
            spaces.delete(space);
            return left || undefined;
          },
        };
      },
    });
    dispatchUnknown = () => new Promise(resolve => inner.handle({ op: "fixture-unknown", id: "unknown", idp } as unknown as WorkerRequest, {
      write: async frame => { resolve(frame); }, replyTask: () => {}, restartOwner: () => "test",
      loginStarted: () => { throw new Error("unknown operation started sign-in"); }, loginFinished: () => {},
    }));
    return { ...inner, handle(request, connection) {
      if (request.op === "service-disconnect-review") {
        if (hooks.old) return connection.replyTask(connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: hooks.old, message: "unknown request" } }));
        return inner.handle(request, { ...connection, write(frame) { hooks.disconnectReview?.(); return connection.write(damaged(frame)); } });
      }
      if (request.op === "service-disconnect") return inner.handle(request, { ...connection, write: frame => connection.write(damaged(frame)) });
      if (request.op === "logout") { effects.requests++; hooks.sent = request.reviewed; }
      if (request.op !== "logout-review") return inner.handle(request, connection);
      effects.reviews++;
      if (hooks.old) return connection.replyTask(connection.write({ v: DAEMON_PROTOCOL_VERSION, id: request.id, ok: false, error: { code: hooks.old, message: "unknown request" } }));
      return inner.handle(request, { ...connection, write(frame) {
        if (frame.ok && "result" in frame && "kind" in frame.result && frame.result.kind === "logout-review") hooks.reviewed?.(frame.result);
        return connection.write(frame);
      } });
    } };
  } });
  async function review() {
    const read = await logoutReviewViaDaemon({ paths, idp, local: true });
    assert.ok(read.ok, "review succeeds");
    return read.result;
  }
  return { home, paths, spaces, effects, hooks, setAccount, close: daemon.close, review, dispatchUnknown, counters,
    logout: (reviewed?: ReturnType<typeof consent>, local = true) => logoutViaDaemon({ paths, idp, local, stopAgents: true, reviewed }),
    signedIn: () => loadIdpSession(home, idp) !== undefined,
  };
}

type Fixture = Awaited<ReturnType<typeof startFixture>>;
let passed = 0;
let failed = 0;
async function cell(name: string, run: () => Promise<string>) {
  try { const counts = await run(); console.log(`PASS ${name}: ${counts}`); passed++; }
  catch (error) {
    const location = error instanceof Error ? /daemon-logout-confirmation\.smoke\.ts:(\d+)/.exec(error.stack ?? "")?.[1] : undefined;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.name : "unknown"}${location ? ` at line ${location}` : ""}`);
    failed++;
  }
}

const usual: [string, HostedAgent[] | null][] = [["alpha", [agent("life-1")]]];
const counts = (f: Fixture) => `stops=${f.effects.stops} disconnects=${f.effects.disconnects} signouts=${Number(!f.signedIn())} requests=${f.effects.requests} reviews=${f.effects.reviews}`;

await cell("mixed worker protocols gate review before forwarding", async () => {
  type Peer = NonNullable<ReturnType<Parameters<typeof routeRequests>[0]["active"]>>;
  const sent: WorkerRequest[] = [], replies: DaemonResponse[] = [];
  const peer = { version: 2, pending: new Map<number, { timer: ReturnType<typeof setTimeout>; resolve: () => void }>(), channel: {
    send(frame: { id: number; request: WorkerRequest }) {
      sent.push(frame.request);
      const pending = peer.pending.get(frame.id);
      clearTimeout(pending?.timer);
      pending?.resolve(); peer.pending.delete(frame.id);
      return true;
    },
  } };
  const status = (): DaemonStatus => ({ state: "ready", protocol: DAEMON_PROTOCOL_VERSION, version: "0.221.0", pid: process.pid, startedAt: observedAt, uptimeMs: 0 });
  const handle = routeRequests({ active: () => peer as unknown as Peer, fenced: () => false, ready: () => true,
    retiring: new Set(), services: {} as Parameters<typeof routeRequests>[0]["services"], status });
  const connection = { write: async (frame: DaemonResponse) => { replies.push(frame); }, replyTask: () => {}, loginStarted: () => {}, loginFinished: () => {}, restartOwner: () => "test" };
  const base = { v: DAEMON_PROTOCOL_VERSION, id: "test", idp } as const;
  const read = { ...base, op: "logout-review" } as const;
  const stop = { ...base, op: "logout", stopAgents: true, reviewed: { idp, mode: "ordinary", account: { kind: "absent" }, spaces: [] } } as const;
  const reviewed: WorkerRequest = { ...stop, reviewed: { ...stop.reviewed, spaces: [] } };
  assert.equal(workerRequestMutates(read), false);
  handle(read, connection); handle(reviewed, connection);
  assert.equal(sent.length, 0);
  assert.equal(replies.length, 2);
  assert.ok(replies.every(reply => !reply.ok && reply.error.code === "UNKNOWN_OP"));
  handle({ ...base, op: "logout" }, connection);
  assert.equal(sent.length, 1);
  peer.version = 3;
  handle(read, connection); handle(reviewed, connection);
  assert.deepEqual(sent.map(row => row.op), ["logout", "logout-review", "logout"]);
  const disconnectReview = { ...base, op: "service-disconnect-review", space: "alpha" } as const;
  const disconnect = { ...base, op: "service-disconnect", space: "alpha" } as const;
  assert.equal(workerRequestMutates(disconnectReview), false);
  handle(disconnectReview, connection); handle(disconnect, connection); handle({ ...disconnect, reviewed: { agents: [] } }, connection);
  assert.equal(sent.length, 3);
  assert.ok(replies.slice(-3).every(reply => !reply.ok && reply.error.code === "UNKNOWN_OP" && /Restart/.test(reply.error.message)));
  peer.version = 4;
  handle(disconnectReview, connection); handle(disconnect, connection);
  assert.deepEqual(sent.slice(-2).map(row => row.op), ["service-disconnect-review", "service-disconnect"]);
  await fixture([], async f => {
    const reply = await f.dispatchUnknown();
    assert.ok(!reply.ok && reply.error.code === "UNKNOWN_OP");
    assert.equal(f.counters.loginsStarted, 0);
    assert.ok(await f.review());
  });
  return "old_forwarded=0 old_signins=0; control plain_forwarded=1 reviewed_forwarded=2";
});

async function changed(name: string, mutate: (f: Fixture) => void, initial = usual) {
  await cell(name, async () => {
    let result = "";
    await fixture(initial, async f => {
      const read = await f.review();
      mutate(f);
      const fresh = await f.review();
      const refused = await f.logout(consent(read));
      assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.outcome === "refused");
      assert.deepEqual(refused.review, fresh);
      assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
      result = counts(f);
      const control = await f.logout(consent(fresh));
      assert.ok(control.ok); assert.equal(f.signedIn(), false);
      assert.equal(f.effects.disconnects, fresh.spaces.length);
      result += `; control ${counts(f)}`;
    });
    return result;
  });
}

await cell("unreviewed stop", async () => {
  let result = "";
  await fixture(usual, async f => {
    const refused = await f.logout();
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.review === undefined);
    assert.equal(f.effects.stops, 0); assert.equal(f.effects.disconnects, 0); assert.equal(f.signedIn(), true);
    result = counts(f);
    assert.ok((await f.logout(consent(await f.review()))).ok);
    assert.equal(f.effects.stops, 1); assert.equal(f.effects.disconnects, 1); assert.equal(f.signedIn(), false);
    result += `; control ${counts(f)}`;
  });
  return result;
});

const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
function cliLogout(terminal: boolean) {
  const args = [cli, "logout", "--idp", idp, "--local", ...(terminal ? [] : ["--stop-agents", "--json"])];
  if (terminal) return terminalLogout(args);
  const child = spawn(process.execPath, args, { stdio: "pipe", timeout: 20_000 });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  return new Promise<{ code: number | null; output: string; errors: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, output, errors }));
  });
}

function terminalLogout(args: string[]) {
  const terminal = spawnPty(process.execPath, args, { name: "xterm", cols: 120, rows: 24, env: process.env });
  let output = "", answered = false;
  return new Promise<{ code: number | null; output: string; errors: string }>((resolve) => {
    const timer = setTimeout(() => { terminal.kill(); resolve({ code: null, output, errors: "timeout" }); }, 20_000);
    terminal.onData(chunk => {
      output += chunk;
      if (!answered && output.includes("Sign out this computer?") && output.includes("Yes") && output.includes("No")) {
        answered = true;
        terminal.write("y");
      }
    });
    terminal.onExit(({ exitCode }) => { clearTimeout(timer); resolve({ code: exitCode, output, errors: "" }); });
  });
}

await cell("terminal consent uses the review shown; changed command exits nonzero", async () => {
  const rows: string[] = [];
  await fixture(usual, async f => {
    let expected: ReviewedLogout | undefined;
    f.hooks.reviewed = review => { expected = consent(review); };
    const result = await cliLogout(true);
    assert.equal(result.code, 0); assert.match(result.output, /helper.*life-1/);
    assert.ok(expected);
    assert.deepEqual(f.hooks.sent, expected);
    assert.equal(f.effects.requests, 2); assert.equal(f.effects.reviews, 1);
    assert.equal(f.effects.stops, 1); assert.equal(f.signedIn(), false);
    rows.push(`terminal ${counts(f)}`);
  });
  await fixture(usual, async f => {
    let expected: ReviewedLogout | undefined;
    f.hooks.reviewed = review => { expected = consent(review); f.spaces.set("alpha", [agent("life-2")]); };
    const result = await cliLogout(false);
    assert.ok(result.code !== null && result.code !== 0);
    assert.match(result.errors, /helper.*life-1/);
    const failure = JSON.parse(result.output);
    assert.equal(failure.error?.cause?.code, "REVIEW_REQUIRED");
    assert.match(failure.error.message, /helper.*life-2/);
    assert.ok(expected); assert.deepEqual(f.hooks.sent, expected);
    assert.equal(f.effects.requests, 1); assert.equal(f.effects.reviews, 1); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    rows.push(`changed ${counts(f)}`);
  });
  return rows.join("; ");
});

await changed("agent added", f => f.spaces.set("alpha", [agent("life-1"), agent("life-2")]));
await changed("agent ended", f => f.spaces.set("alpha", []));
await changed("same name and another lifecycle", f => f.spaces.set("alpha", [agent("life-2")]));
await changed("space added", f => f.spaces.set("beta", []));
await changed("space gone", f => f.spaces.delete("alpha"));
await changed("known to unknown", f => f.spaces.set("alpha", null));
await changed("unknown to known", f => f.spaces.set("alpha", []), [["alpha", null]]);
await changed("running agent missing a lifecycle ID", f => f.spaces.set("alpha", [{ ...agent("life-1"), lifecycleUid: undefined }]));
await changed("account replaced with identical rows", f => f.setAccount("next-owner"));
await changed("zero spaces and account replaced", f => f.setAccount("next-owner"), []);
await cell("signed-in to absent", async () => {
  let result = "";
  await fixture([], async f => {
    const shown = await f.review();
    rmSync(join(f.home, "idp-sessions.json"));
    const refused = await f.logout(consent(shown));
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED");
    const fresh = await f.review();
    assert.deepEqual(refused.review, fresh); assert.deepEqual(fresh.account, { kind: "absent" });
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), false);
    const control = await f.logout(consent(fresh));
    assert.ok(control.ok && "localLogin" in control.result && control.result.localLogin === "absent");
    result = "stops=0 disconnects=0 signouts=0; control already_absent=1";
  });
  return result;
});

await cell("review from another mode", async () => {
  let result = "";
  await fixture([], async f => {
    const read = await f.review();
    const refused = await f.logout(consent(read), false);
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.review?.mode === "ordinary");
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    result = counts(f);
    assert.ok((await f.logout(consent(read))).ok);
    result += `; control ${counts(f)}`;
  });
  return result;
});

await cell("bridge sends only review fields and passes fresh rows", async () => {
  let result = "";
  await fixture([], async f => {
    const bridge = async (body: Record<string, unknown>) => {
      const output = new PassThrough();
      let raw = "";
      output.on("data", chunk => { raw += String(chunk); });
      await runDesktopBridge({ version: "0.221.0", resolveTarget: () => ({ paths: f.paths, home: f.home }),
        input: Readable.from([JSON.stringify({ idp, ...body }) + "\n"]), output });
      return JSON.parse(raw.trim());
    };
    const read = await bridge({ op: "logout-review" });
    assert.equal(read.ok, true);
    assert.deepEqual(Object.keys(read.result).sort(), ["account", "idp", "kind", "mode", "spaces"]);
    assert.deepEqual(Object.keys(read.result.account).sort(), ["kind", "owner"]);
    assert.equal(read.result.mode, "ordinary");
    f.setAccount("next-owner");
    const attempt = await bridge({ op: "logout", stopAgents: true, reviewed: consent(read.result) });
    assert.equal(attempt.ok, false); assert.equal(attempt.error.code, "REVIEW_REQUIRED");
    const fresh = await bridge({ op: "logout-review" });
    assert.deepEqual(attempt.error.review, fresh.result);
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    result = counts(f);
    const control = await logoutReviewViaDaemon({ paths: f.paths, idp, local: true });
    assert.ok(control.ok); assert.ok((await f.logout(consent(control.result))).ok);
    for (const code of ["UNKNOWN_OP", "UNKNOWN_FIELD"] as const) {
      f.hooks.old = code;
      const old = await bridge({ op: "logout-review" });
      assert.equal(old.ok, false); assert.equal(old.error.code, "UNKNOWN_OP");
      assert.equal(f.effects.requests, 2);
    }
    result += `; control ${counts(f)}`;
  });
  return result;
});

await cell("a Manager nobody was asked about doesn't keep the sign-in where the server is gone, and the answer says that something is left", async () => {
  let result = "";
  const unread = async (): Promise<string[]> => { throw new Error("Cannot verify the retained Managers' sign-ins"); };
  for (const [left, managers] of [[true, async () => ["alpha"]], [true, unread], [false, async () => []]] as const) await fixture([["alpha", []]], async f => {
    f.hooks.managers = managers;
    const answer = await askBridge(f, { op: "logout", idp, stopAgents: true, reviewed: consent((await askBridge(f, { op: "logout-review", idp })).result) });
    assert.equal(f.signedIn(), false); assert.equal(f.effects.disconnects, 0);
    if (left) assert.deepEqual([answer.ok, answer.error.code, answer.error.changed, pendingLogoutCleanups(f.home).length], [false, "OPERATION_PARTIAL", [{ kind: "local-login", idp, cleared: true }], 1]);
    else assert.deepEqual([answer.ok, answer.result.serverRevoked, pendingLogoutCleanups(f.home).length], [true, false, 0]);
    result += `${left ? "left" : "control"} ${counts(f)}; `;
  });
  return result;
});

await cell("an unfinished sign-out hands the window the spaces and conversations that didn't confirm it", async () => {
  let result = "";
  for (const unfinished of [true, false]) await fixture([["alpha", []]], async f => {
    process.env.COTAL_HOME = f.home;
    recordMesh({ space: "alpha", server: "nats://127.0.0.1:1", root: f.home, mode: "user", origin: "catalog", catalogRole: "member", catalogOwner: createHash("sha256").update(`${new URL(idp).origin}\0initial-owner`).digest("hex"),
      userAuth: { provider: "cotal", idp: { url: idp, issuer: idp, audience: "cotal" } }, ts: observedAt });
    f.hooks.managers = async () => unfinished ? ["alpha", "beta"] : ["alpha"];
    f.hooks.disconnect = () => ({ registrationMayStay: true });
    const chat: ConversationSignOut = { kind: "conversation-sign-out", name: "unfinished-sign-out", retire: async () => [{ label: "private name", space: "alpha" }] };
    registry.register(chat);
    try {
      const answer = await askBridge(f, { op: "logout", idp, stopAgents: true, reviewed: consent((await askBridge(f, { op: "logout-review", idp })).result) });
      assert.deepEqual([f.signedIn(), f.effects.disconnects, answer.ok], [false, 1, !unfinished]);
      const { unconfirmedSpaces, unconfirmedConversationCount, unconfirmedConversationsAllMemberSpaces } = unfinished ? answer.error.detail : answer.result;
      assert.deepEqual([unconfirmedSpaces, unconfirmedConversationCount, unconfirmedConversationsAllMemberSpaces], [["alpha"], 1, true]);
      if (unfinished) assert.deepEqual([answer.error.code, answer.error.changed], ["OPERATION_PARTIAL", [{ kind: "local-login", idp, cleared: true }]]);
      assert.ok(!JSON.stringify(answer).includes("private name"));
    } finally { registry.unregister(chat.kind, chat.name); }
    result += `${unfinished ? "unfinished" : "control"} ${counts(f)}; `;
  });
  return result;
});

await cell("a Manager that isn't confirmed stopped keeps the sign-in where the server is gone", async () => {
  let result = "";
  await fixture([["alpha", []]], async f => {
    const bridge = async (body: Record<string, unknown>) => {
      const output = new PassThrough();
      let raw = "";
      output.on("data", chunk => { raw += String(chunk); });
      await runDesktopBridge({ version: "0.221.0", resolveTarget: () => ({ paths: f.paths, home: f.home }), input: Readable.from([JSON.stringify({ idp, ...body }) + "\n"]), output });
      return JSON.parse(raw.trim().split("\n").at(-1)!);
    };
    const signOut = async () => bridge({ op: "logout", stopAgents: true, reviewed: consent((await bridge({ op: "logout-review" })).result) });
    const asked: boolean[] = [];
    f.hooks.preflight = async () => { throw new Error("could not reach the server"); };
    f.hooks.disconnect = local => { asked.push(local); throw new Error("the Manager is still running"); };
    process.env.COTAL_HOME = f.home;
    recordMesh({ space: "alpha", server: "nats://127.0.0.1:1", root: f.home, mode: "user", origin: "catalog", catalogOwner: createHash("sha256").update(`${new URL(idp).origin} initial-owner`).digest("hex"),
      userAuth: { provider: "cotal", idp: { url: idp, issuer: idp, audience: "cotal" } }, ts: observedAt });
    // Neither way of the look before the stop answers, so nothing is stopped.
    const unlooked = await signOut();
    assert.equal(unlooked.ok, false); assert.match(unlooked.error.message, /couldn't disconnect alpha/); assert.equal(f.signedIn(), true); assert.equal(asked.length, 0);
    let first = true;
    f.hooks.preflight = async () => { if (first) { first = false; throw new Error("could not reach the server"); } };
    const running = await signOut();
    assert.equal(running.ok, false); assert.match(running.error.message, /couldn't disconnect alpha, so it stopped signing out/); assert.equal(f.signedIn(), true); assert.deepEqual(asked, [true]);
    first = true;
    f.hooks.disconnect = local => { asked.push(local); };
    const done = await signOut();
    assert.equal(done.ok, true); assert.deepEqual([done.result.serverRevoked, done.result.localLoginCleared, f.signedIn()], [false, true, false]); assert.deepEqual(asked, [true, true]);
    // A server that didn't answer isn't offered for the next sign-in, so its row goes with the account.
    const { account } = (await bridge({ op: "status", idp: undefined })).result; assert.equal(account.mode, "signed-out"); assert.equal(account.idpUrl, undefined);
    assert.equal(existsSync(join(f.home, "daemon", "signed-out-account.json")), false);
    result = counts(f);
  });
  return result;
});

await cell("a space whose agents go on keeps the sign-in, the other spaces are left, and another try finishes without the server", async () => {
  let result = "";
  for (const localOnly of [false, true]) await fixture([["alpha", [agent("life-1")]], ["beta", [agent("life-2")]]], async f => {
    process.env.COTAL_HOME = f.home;
    for (const space of ["alpha", "beta"]) recordMesh({ space, server: "nats://127.0.0.1:1", root: f.home, mode: "user", origin: "catalog", catalogOwner: createHash("sha256").update(`${new URL(idp).origin}\0initial-owner`).digest("hex"),
      userAuth: { provider: "cotal", idp: { url: idp, issuer: idp, audience: "cotal" } }, ts: observedAt });
    // What the window's sign-out on this computer only is for.
    if (localOnly) writeFileSync(join(f.home, "daemon", "account-spaces.json"), "{damaged", { mode: 0o600 });
    const mode = localOnly ? { localOnly } : {};
    const signOut = async () => askBridge(f, { op: "logout", idp, ...mode, stopAgents: true, reviewed: consent((await askBridge(f, { op: "logout-review", idp, ...mode })).result) });
    let first = true;
    f.hooks.disconnect = () => { if (first) { first = false; throw new AgentsStillRun("MANAGER_UNAVAILABLE", "1 agent of this space is still running", "try again"); } };
    const { ok, error } = await signOut();
    assert.deepEqual([ok, f.signedIn(), [...f.spaces.keys()]], [false, true, ["alpha"]]);
    if (localOnly) { assert.deepEqual([error.code, error.detail.localOnlyFailed], ["OPERATION_PARTIAL", true]); assert.match(error.message, /\(alpha: 1 agent of this space is still running\)/); }
    else assert.deepEqual([error.detail.failedSpace, error.detail.stillConnectedSpaces, error.detail.stoppedAgents.map((row: { space: string }) => row.space), error.detail.rawReason], ["alpha", [], ["beta"], "1 agent of this space is still running"]);
    const done = await signOut();
    assert.deepEqual([done.ok, f.signedIn(), f.spaces.size], [true, false, 0]);
    result += `${localOnly ? "this computer only" : "window"} ${counts(f)}; `;
  });
  return result;
});

await cell("order and preflight change", async () => {
  let result = "";
  await fixture([["alpha", [agent("life-1"), agent("life-2")]], ["beta", []]], async f => {
    const before = await f.review();
    const parked = deferred(), proceed = deferred();
    f.hooks.preflight = () => { parked.release(); return proceed.ready; };
    const attempt = f.logout(consent(before));
    await parked.ready;
    try {
      f.spaces.set("alpha", [agent("life-1"), agent("life-2"), agent("life-3")]);
      const concurrent = await f.logout(consent(before));
      assert.ok(!concurrent.ok && concurrent.code === "LOGIN_IN_PROGRESS");
      const review = await logoutReviewViaDaemon({ paths: f.paths, idp, local: true });
      assert.ok(!review.ok && review.code === "LOGIN_IN_PROGRESS");
    } finally { proceed.release(); }
    const refused = await attempt;
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED");
    const fresh = await f.review();
    assert.deepEqual(refused.review, fresh);
    assert.equal(f.effects.stops, 0); assert.equal(f.effects.disconnects, 0); assert.equal(f.signedIn(), true);
    result = counts(f);
    const reviewed = consent(fresh);
    reviewed.spaces.reverse().forEach(row => row.agents?.reverse());
    assert.ok((await f.logout(reviewed)).ok);
    assert.equal(f.effects.stops, 3); assert.equal(f.effects.disconnects, 2); assert.equal(f.signedIn(), false);
    result += `; control ${counts(f)}`;
  });
  return result;
});

await cell("simultaneous confirmed sign-outs", async () => {
  let result = "";
  await fixture(usual, async f => {
    const reviewed = consent(await f.review());
    const parked = deferred(), proceed = deferred();
    f.hooks.preflight = () => { parked.release(); return proceed.ready; };
    const original = f.logout(reviewed);
    await parked.ready;
    try {
      const competing = await f.logout(reviewed);
      assert.ok(!competing.ok && competing.code === "LOGIN_IN_PROGRESS");
      assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    } finally { proceed.release(); }
    assert.ok((await original).ok);
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 1); assert.equal(f.signedIn(), false);
    result = counts(f);
  });
  return result;
});

function command() {
  return registry.resolve<Command>("command", "logout").run({ values: { idp, local: true, "stop-agents": true, json: true }, positionals: [], raw: [] });
}

async function captureCommand() {
  let output = "";
  const previous = console.error;
  const stdout = console.log;
  console.error = (value: string) => { output += value; };
  console.log = () => {};
  try { await command(); return { output }; }
  catch (error) { return { output, error }; }
  finally { console.error = previous; console.log = stdout; }
}

await cell("command review, account flip at review reply, and older service", async () => {
  const rows: string[] = [];
  await fixture(usual, async f => {
    let flips = 0;
    f.hooks.reviewed = () => { f.setAccount("next-owner"); flips++; };
    const changed = await captureCommand();
    assert.ok(changed.output.includes("life-1"));
    assert.ok(isCommandFailure(changed.error) && changed.error.native?.code === "REVIEW_REQUIRED");
    assert.match(changed.error.message, /Run it again/);
    assert.equal(f.effects.requests, 1); assert.equal(f.effects.reviews, 1); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    assert.equal(flips, 1);
    rows.push(`changed ${counts(f)}`);
  });
  for (const code of ["UNKNOWN_OP", "UNKNOWN_FIELD"] as const) await fixture(usual, async f => {
    f.hooks.old = code;
    const old = await captureCommand();
    assert.ok(isCommandFailure(old.error) && old.error.native?.code === code);
    assert.match(old.error.message, /older version/);
    assert.match(old.error.remedy ?? "", /cotal daemon stop.*cotal daemon start/);
    assert.equal(f.effects.requests, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    rows.push(`old ${counts(f)}`);
  });
  await fixture([...usual, ["beta", null]], async f => {
    const unchanged = await captureCommand();
    assert.equal(unchanged.error, undefined);
    assert.ok(unchanged.output.includes("life-1") && unchanged.output.includes("beta"));
    assert.equal(f.effects.requests, 1); assert.equal(f.effects.reviews, 1); assert.equal(f.effects.stops, 1); assert.equal(f.signedIn(), false);
    rows.push(`control ${counts(f)}`);
  });
  return rows.join("; ");
});

for (const mode of ["ordinary", "local", "local-only"] as const) {
  await cell(`stopped ${mode} review`, async () => {
    let result = "";
    await fixture([], async f => {
      await f.close();
      if (mode === "ordinary") rmSync(join(f.home, "idp-sessions.json"));
      if (mode === "local-only") writeFileSync(join(f.home, "daemon", "account-spaces.json"), "{damaged", { mode: 0o600 });
      const opts = { paths: f.paths, home: f.home, idp, local: mode === "local", localOnly: mode === "local-only" };
      const before = snapshot(f.home);
      const review = await readStoppedDaemonLogoutReview(opts);
      assert.ok(review.ok); assert.equal(review.result.mode, mode); assert.deepEqual(snapshot(f.home), before);
      const denied = await runStoppedDaemonLogout({ ...opts, stopAgents: true });
      assert.ok(!denied.ok && denied.error.code === "REVIEW_REQUIRED"); assert.deepEqual(snapshot(f.home), before);
      const out = await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: consent(review.result) });
      assert.ok(out.ok); assert.equal(f.signedIn(), false);
      result = `stops=0 disconnects=0 signouts=0; control stops=0 disconnects=0 signouts=${Number(mode !== "ordinary")}`;
    });
    return result;
  });
}

await cell("local-only refuses an unrecoverable sign-in store", async () => {
  await fixture([], async f => {
    await f.close();
    const file = join(f.home, "idp-sessions.json");
    const original = readFileSync(file, "utf8").trimEnd();
    const opts = { paths: f.paths, home: f.home, idp, localOnly: true };
    writeFileSync(file, "{damaged");
    const before = snapshot(f.home);
    const refused = await readStoppedDaemonLogoutReview(opts);
    assert.ok(!refused.ok && refused.error.detail?.localOnlyFailed === true);
    const attempt = await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: { idp, mode: "local-only", account: { kind: "absent" }, spaces: [] } });
    assert.ok(!attempt.ok && attempt.error.detail?.localOnlyFailed === true);
    assert.equal(readFileSync(file, "utf8"), "{damaged");
    assert.deepEqual(snapshot(f.home), before);
    writeFileSync(file, original.slice(0, -1));
    const recovered = await readStoppedDaemonLogoutReview(opts);
    assert.ok(recovered.ok && recovered.result.account.kind === "signed-in");
    assert.ok((await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: consent(recovered.result) })).ok);
    assert.equal(f.signedIn(), false);
  });
  return "stops=0 disconnects=0 signouts=0 bytes_unchanged=1; control stops=0 disconnects=0 signouts=1";
});

await cell("legacy sign-in refuses review but plain logout works", async () => {
  await fixture([], async f => {
    saveIdpSession(f.home, idp, { token: "fixture-session", expiresAt: 2_000_000_000 });
    const review = await logoutReviewViaDaemon({ paths: f.paths, idp, local: true });
    assert.ok(!review.ok && review.code === "SCHEMA_INVALID" && !review.detail);
    const denied = await f.logout({ idp, mode: "local", account: { kind: "absent" }, spaces: [] });
    assert.ok(!denied.ok && denied.code === "SCHEMA_INVALID" && !denied.detail);
    assert.equal(f.signedIn(), true);
    assert.ok((await logoutViaDaemon({ paths: f.paths, idp, local: true })).ok);
    assert.equal(f.signedIn(), false);
  });
  return "stops=0 disconnects=0 signouts=0; control stops=0 disconnects=0 signouts=1";
});

await cell("stopped review without lock and with parked receipt", async () => {
  await fixture([], async f => {
    await f.close();
    const opts = { paths: f.paths, home: f.home, idp, local: true };
    const withLock = snapshot(f.home);
    assert.ok((await readStoppedDaemonLogoutReview(opts)).ok);
    assert.deepEqual(snapshot(f.home), withLock);
    rmSync(f.paths.lock);
    const noLock = snapshot(f.home);
    assert.ok((await readStoppedDaemonLogoutReview(opts)).ok);
    assert.deepEqual(snapshot(f.home), noLock);
    const parked = startupRecoveryParkedReceiptFile(f.paths);
    const bytes = JSON.stringify({ v: 1, unit: "fixture.service", unitPath: join(f.home, "fixture.service"), unitSha256: "a".repeat(64), installedAt: observedAt });
    writeFileSync(parked, bytes, { mode: 0o600 });
    const before = snapshot(f.home);
    const review = await readStoppedDaemonLogoutReview(opts);
    assert.ok(!review.ok && /starting or stopping/.test(review.error.message));
    assert.equal(readFileSync(parked, "utf8"), bytes);
    assert.throws(() => lstatSync(unitReceiptFile(f.paths)), { code: "ENOENT" });
    assert.deepEqual(snapshot(f.home), before);
    // The way out that the answer names: a stop puts the record back, and then sign-out goes on.
    try { serviceToStop(f.paths, undefined); } catch { /* The fixture's record names no real unit. */ }
    assert.throws(() => lstatSync(parked), { code: "ENOENT" });
    assert.equal(readFileSync(unitReceiptFile(f.paths), "utf8"), bytes);
    assert.ok((await readStoppedDaemonLogoutReview(opts)).ok);
    renameSync(unitReceiptFile(f.paths), parked);
    assert.ok((await runStoppedDaemonLogout(opts)).ok);
    assert.equal(readFileSync(unitReceiptFile(f.paths), "utf8"), bytes);
    assert.throws(() => lstatSync(parked), { code: "ENOENT" });
  });
  return "writes=0 parked_refused=1 stop_restored=1; controls reviews=3 writes=0 plain_restored=1";
});

await cell("a settings folder that can't be used is not called a start or a stop", async () => {
  await fixture([], async f => {
    await f.close();
    const opts = { paths: f.paths, home: f.home, idp, local: true }, folder = dirname(f.paths.lock);
    rmSync(f.paths.lock);
    const refused = async (reason: string) => {
      const answer = await runStoppedDaemonLogout(opts);
      assert.ok(!answer.ok);
      assert.equal(answer.error.message, `Cotal couldn't use the background service's settings folder (${reason}), so you're still signed in`);
      assert.equal(f.signedIn(), true);
    };
    chmodSync(folder, 0o500);
    try { await refused("EACCES"); } finally { chmodSync(folder, 0o700); }
    mkdirSync(f.paths.lock, { mode: 0o700 });
    await refused("EISDIR");
    rmSync(f.paths.lock, { recursive: true });
    assert.ok((await runStoppedDaemonLogout(opts)).ok);
    assert.equal(f.signedIn(), false);
  });
  return "refused=2 signed_in=2; control signouts=1";
});

await cell("stopped compare re-reads the retained Manager before disconnect", async () => {
  let result = "";
  await fixture([], async f => {
    await f.close();
    const version = "0.221.0", space = "alpha", invocation = "b".repeat(32);
    const nonce = "a".repeat(64);
    const where = linuxManagerHost.location(f.home, space, f.paths, { v: 1, version, nonce });
    const binding = { ...managerLogin(idp, "initial-owner", "fixture-session"), id: space, revision: 1 };
    mkdirSync(dirname(where.file), { recursive: true, mode: 0o700 });
    writeFileSync(where.file, JSON.stringify({ v: 1, version, nonce, binding }), { mode: 0o600 });
    writeFileSync(where.identity, JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), invocation, launch: createHash("sha256").update(nonce).digest("hex") }), { mode: 0o600 });
    const cgroup = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    assert.ok(cgroup);
    const bin = join(f.home, "stand-in");
    mkdirSync(bin, { mode: 0o700 });
    writeFileSync(join(bin, "systemctl"), `#!/bin/sh\ncase "$3" in\nshow) printf '%s\\n' ${["MainPID=" + process.pid, "ControlGroup=" + cgroup, "Transient=yes", "InvocationID=" + invocation].map(shellPath).join(" ")} ;;\n*) exit 42 ;;\nesac\n`, { mode: 0o700 });
    process.env.PATH = `${bin}:${process.env.PATH}`;
    let inventories = 0;
    let changeAt = Infinity;
    let unreadable = false;
    let overLimit = false;
    const stop = await listenUnixManager(where.socket, socket => {
      socket.once("data", chunk => {
        const request = JSON.parse(String(chunk));
        const lifecycleUid = ++inventories === changeAt ? "life-new" : "life-old";
        const agents = overLimit ? Array.from({ length: 14 }, () => ({ ...agent(lifecycleUid), cwd: "/" + "x".repeat(3900), id: "fixture-agent" }))
          : [{ ...agent(lifecycleUid), id: "fixture-agent" }];
        socket.end(JSON.stringify({ kind: "machine-agents-result", attemptId: request.frame.attemptId, ok: !unreadable, agents }) + "\n");
      });
    });
    try {
      const opts = { paths: f.paths, home: f.home, idp, local: true };
      const shown = await readStoppedDaemonLogoutReview(opts);
      assert.ok(shown.ok && shown.result.spaces[0]?.agents?.[0]?.id === "life-old");
      const before = snapshot(f.home);
      changeAt = inventories + 2;
      const refusal = await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: consent(shown.result) });
      assert.ok(!refusal.ok && refusal.error.code === "REVIEW_REQUIRED");
      assert.equal(refusal.error.review?.spaces[0]?.agents?.[0]?.id, "life-new");
      assert.equal(inventories, changeAt);
      assert.equal(f.signedIn(), true); assert.deepEqual(snapshot(f.home), before);
      const matched = await readStoppedDaemonLogoutReview(opts);
      assert.ok(matched.ok && matched.result.spaces[0]?.agents?.[0]?.id === "life-old");
      assert.deepEqual(snapshot(f.home), before);
      overLimit = true;
      const bounded = await readStoppedDaemonLogoutReview(opts);
      assert.ok(bounded.ok && bounded.result.spaces.length === 1 && bounded.result.spaces[0]?.agents === null);
      overLimit = false; unreadable = true;
      const unknown = await readStoppedDaemonLogoutReview(opts);
      assert.ok(unknown.ok && unknown.result.spaces.length === 1 && unknown.result.spaces[0]?.agents === null);
      const plain = await runStoppedDaemonLogout(opts);
      assert.ok(!plain.ok && plain.error.code === "DEPENDENCY_UNAVAILABLE");
      assert.equal(f.signedIn(), true); assert.deepEqual(snapshot(f.home), before);
      writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
      const unverified = await readStoppedDaemonLogoutReview(opts);
      assert.ok(!unverified.ok);
      assert.ok(!(await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: consent(unknown.result) })).ok);
      assert.equal(f.signedIn(), true);
      result = `stops=0 disconnects=0 signouts=0 inventory_reads=${changeAt}; control fresh_read=1 unknown_reads=2 unverified_refused=2`;
    } finally { stop(); }
  });
  return result;
});

await cell("stopped sign-out honors a reviewed unknown Manager", async () => {
  await fixture([], async f => {
    await f.close();
    const version = "0.221.0", invocation = "b".repeat(32);
    const bin = join(f.home, "stand-in");
    mkdirSync(bin, { mode: 0o700 });
    const children: { stop: () => void; done: Promise<unknown> }[] = [];
    let cases = "";
    try {
      for (const [space, known] of [["alpha", false], ["beta", true]] as const) {
        const nonce = (known ? "c" : "a").repeat(64);
        const where = linuxManagerHost.location(f.home, space, f.paths, { v: 1, version, nonce });
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import { createServer } from 'node:net';
          import { chmodSync } from 'node:fs';
          const server = createServer(socket => socket.once('data', chunk => {
            const { frame } = JSON.parse(String(chunk));
            socket.end(JSON.stringify({ kind: 'machine-agents-result', attemptId: frame.attemptId, ok: ${known}, agents: ${JSON.stringify([{ ...agent("life-1"), id: "fixture-agent" }])} }) + '\\n');
          }));
          server.listen(process.argv[1], () => { chmodSync(process.argv[1], 0o600); process.stdout.write('ready\\n'); });
        `, where.socket], { stdio: ["ignore", "pipe", "ignore"] });
        const done = once(child, "exit");
        children.push({ stop: () => { child.kill(); }, done });
        await Promise.race([once(child.stdout, "data"), done.then(() => { throw new Error("stand-in exited before readiness"); })]);
        const pid = child.pid!;
        const cgroup = /^0::(.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
        assert.ok(cgroup);
        const binding = { ...managerLogin(idp, "initial-owner", "fixture-session"), id: space, revision: 1 };
        mkdirSync(dirname(where.file), { recursive: true, mode: 0o700 });
        writeFileSync(where.file, JSON.stringify({ v: 1, version, nonce, binding }), { mode: 0o600 });
        writeFileSync(where.identity, JSON.stringify({ pid, birth: processBirth(pid), invocation, launch: createHash("sha256").update(nonce).digest("hex") }), { mode: 0o600 });
        const fields = ["MainPID=" + pid, "ControlGroup=" + cgroup, "Transient=yes", "InvocationID=" + invocation];
        cases += `${shellPath(where.unit)}) case "$3" in\nshow) printf '%s\\n' ${fields.map(shellPath).join(" ")} ;;\nstop) kill -TERM ${pid}; while test -r /proc/${pid}/stat && kill -0 ${pid} 2>/dev/null; do sleep .01; done ;;\n*) exit 42 ;;\nesac ;;\n`;
      }
      writeFileSync(join(bin, "systemctl"), `#!/bin/sh\nfor unit do :; done\ncase "$unit" in\n${cases}*) exit 42 ;;\nesac\n`, { mode: 0o700 });
      process.env.PATH = `${bin}:${process.env.PATH}`;
      const opts = { paths: f.paths, home: f.home, idp, local: true };
      const plain = await runStoppedDaemonLogout(opts);
      assert.ok(!plain.ok);
      assert.equal(f.signedIn(), true);
      const read = await readStoppedDaemonLogoutReview(opts);
      assert.ok(read.ok);
      const rows = new Map(read.result.spaces.map(row => [row.space, row.agents]));
      assert.equal(rows.size, 2); assert.equal(rows.get("alpha"), null); assert.equal(rows.get("beta")?.[0]?.id, "life-1");
      const confirmed = await runStoppedDaemonLogout({ ...opts, stopAgents: true, reviewed: consent(read.result) });
      assert.ok(confirmed.ok);
      assert.equal(f.signedIn(), false);
      await Promise.all(children.map(child => child.done));
    } finally {
      for (const child of children) child.stop();
      await Promise.allSettled(children.map(child => child.done));
    }
  });
  return "plain_refused=1 signouts=0; control unknown=1 known=1 stopped_managers=2 signouts=1";
});

function snapshot(path: string): unknown {
  const stat = lstatSync(path);
  return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, ...(stat.isDirectory() ? readdirSync(path).sort().map(name => [name, snapshot(join(path, name))]) : [])];
}

await cell("read does not write and malformed reviews refuse", async () => {
  let result = "";
  await fixture(usual, async f => {
    const before = snapshot(f.home), review = await f.review();
    assert.deepEqual(snapshot(f.home), before);
    const good = consent(review);
    const raw = { v: DAEMON_PROTOCOL_VERSION, id: "test", op: "logout", idp, local: true, stopAgents: true };
    for (const invalid of [{ ...good, unknown: true }, { ...good, spaces: [...good.spaces, ...good.spaces] }, { ...good, spaces: [{ space: "alpha", agents: ["bad id"] }] }, { ...good, spaces: [{ space: "alpha", agents: ["life-1", "life-1"] }] }]) {
      const parsed = parseRequest(JSON.stringify({ ...raw, reviewed: invalid }));
      assert.ok(!parsed.ok && parsed.code === "BAD_FIELD");
    }
    const session = join(f.home, "idp-sessions.json");
    chmodSync(session, 0o400);
    const denied = await logoutViaDaemon({ paths: f.paths, idp, local: true, fixPermissions: true });
    assert.ok(!denied.ok && denied.code === "REVIEW_REQUIRED");
    assert.equal(lstatSync(session).mode & 0o777, 0o400);
    chmodSync(session, 0o600);
    result = counts(f);
    assert.ok((await f.logout(good)).ok);
    result += `; control ${counts(f)}`;
  });
  return result;
});

await cell("oversized review is refused without shortening it", async () => {
  let result = "";
  await fixture(usual, async f => {
    const shown = await f.review();
    f.spaces.set("alpha", Array.from({ length: 460 }, (_, index) => ({
      ...agent(`life-${index}`), name: "n".repeat(128), application: "a".repeat(128),
    })));
    const read = await logoutReviewViaDaemon({ paths: f.paths, idp, local: true });
    assert.ok(!read.ok && read.code === "LINE_TOO_LONG" && !read.review);
    const denied = await f.logout(consent(shown));
    assert.ok(!denied.ok && denied.code === "LINE_TOO_LONG" && !denied.review);
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0); assert.equal(f.signedIn(), true);
    result = counts(f);
    f.spaces.set("alpha", usual[0]![1]);
    assert.ok((await f.logout(consent(shown))).ok);
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 1); assert.equal(f.signedIn(), false);
    result += `; control ${counts(f)}`;
  });
  return result;
});

const disconnectSpace = "alpha";
async function removalReview(f: Fixture, space = disconnectSpace) {
  const reply = await serviceViaDaemon({ paths: f.paths, op: "service-disconnect-review", space });
  assert.ok(reply.ok);
  return reply.result;
}

const removalCases: [string, HostedAgent[] | null, HostedAgent[] | null][] = [
  ["agent started", [agent("life-1")], [agent("life-1"), agent("life-2")]],
  ["agent ended and the list can't be read", [agent("life-1")], null],
  ["inventory became readable", null, [agent("life-1")]],
];
for (const [label, before, after] of removalCases) await cell(`space removal refuses when ${label}`, async () => {
  let stopped = 0;
  await fixture([[disconnectSpace, before]], async f => {
    const shown = await removalReview(f);
    f.spaces.set(disconnectSpace, after);
    const target = { paths: f.paths, op: "service-disconnect", space: disconnectSpace } as const;
    const refused = await serviceViaDaemon({ ...target, reviewed: { agents: shown.agents?.map(agent => agent.id) ?? null } });
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.outcome === "refused");
    assert.equal(refused.message, "The running agents changed. Check the list again.");
    const fresh = await removalReview(f);
    assert.deepEqual(refused.review, fresh);
    assert.equal(f.effects.stops, 0); assert.equal(f.effects.disconnects, 0);
    const control = await serviceViaDaemon({ ...target, reviewed: { agents: fresh.agents?.map(agent => agent.id) ?? null } });
    assert.ok(control.ok); assert.equal(control.result.state, "disconnected");
    assert.equal(f.effects.disconnects, 1); stopped = f.effects.stops;
    assert.equal(stopped, after?.length ?? 0);
    assert.equal(f.signedIn(), true);
  });
  return `stops=0 disconnects=0; control stops=${stopped} disconnects=1`;
});

for (const [label, before] of [["the agents it showed have ended", [agent("life-1")]], ["the list can be read now and is empty", null]] as [string, HostedAgent[] | null][])
  await cell(`space removal goes on when ${label}`, async () => {
    const none = /No agent was running when Cotal checked, so there was none to stop\.$/;
    await fixture([[disconnectSpace, before]], async f => {
      const shown = await removalReview(f);
      assert.equal(shown.agents?.length, before?.length);
      f.spaces.set(disconnectSpace, []);
      const gone = await serviceViaDaemon({ paths: f.paths, op: "service-disconnect", space: disconnectSpace, reviewed: { agents: shown.agents?.map(agent => agent.id) ?? null } });
      assert.ok(gone.ok && gone.result.state === "disconnected"); assert.match(gone.result.message, none);
      assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 0);
    });
    await fixture([[disconnectSpace, before]], async f => {
      const control = await serviceViaDaemon({ paths: f.paths, op: "service-disconnect", space: disconnectSpace, reviewed: { agents: before?.map(({ lifecycleUid }) => lifecycleUid!) ?? null } });
      assert.ok(control.ok && control.result.state === "disconnected"); assert.doesNotMatch(control.result.message, none);
      assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, before?.length ?? 0);
    });
    return `disconnects=1 stops=0; control disconnects=1 stops=${before?.length ?? 0}`;
  });

await cell("a list that can't be read is unknown for every space, not empty", async () => {
  await fixture([], async f => {
    f.hooks.inventory = async () => { throw new Error("the list can't be read"); };
    assert.equal((await removalReview(f)).agents, null);
    const refused = await serviceViaDaemon({ paths: f.paths, op: "service-disconnect", space: disconnectSpace, reviewed: { agents: ["life-1"] } });
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.review?.agents === null);
    assert.equal(f.effects.disconnects, 0);
    f.hooks.inventory = undefined;
    assert.deepEqual((await removalReview(f)).agents, []);
  });
  return "unknown=1 refusals=1 disconnects=0; control empty=1";
});

await cell("space removal distinguishes no consent, no agents and another space", async () => {
  await fixture(usual, async f => {
    const target = { paths: f.paths, op: "service-disconnect", space: disconnectSpace } as const;
    const held = await serviceViaDaemon(target);
    assert.ok(!held.ok && held.code === "REVIEW_REQUIRED" && held.review?.agents?.length === 1);
    assert.equal(held.message, "Review which agents will stop before you remove this space. Nothing was stopped or removed.");
    f.spaces.set("beta", [agent("other-life")]);
    const other = await removalReview(f, "beta");
    const wrong = await serviceViaDaemon({ ...target, reviewed: { agents: other.agents!.map(agent => agent.id) } });
    assert.ok(!wrong.ok && wrong.code === "REVIEW_REQUIRED" && wrong.review?.space === disconnectSpace);
    assert.equal(f.effects.stops, 0); assert.equal(f.effects.disconnects, 0);
    f.spaces.set(disconnectSpace, []);
    const control = await serviceViaDaemon(target);
    assert.ok(control.ok && control.result.state === "disconnected");
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 0);
    assert.equal(f.spaces.get("beta")?.length, 1);
  });
  return "refusals=2 stops=0 disconnects=0; control disconnects=1 other_spaces_untouched=1";
});

await cell("a stalled inventory is unknown, and an older endpoint gets no CLI removal", async () => {
  await fixture(usual, async f => {
    f.hooks.inventory = () => new Promise(() => {});
    const unknown = await removalReview(f);
    assert.equal(unknown.agents, null);
    const target = { paths: f.paths, op: "service-disconnect", space: disconnectSpace } as const;
    const refused = await serviceViaDaemon(target);
    assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && refused.review?.agents === null);
    assert.equal(f.effects.disconnects, 0);
    f.hooks.inventory = undefined;
    const run = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "daemon", "service-disconnect", "--space", disconnectSpace, "--stop-agents", "--json"], { stdio: "pipe", timeout: 20_000 });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); }); child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.once("error", reject); child.once("close", code => resolve({ code, stdout, stderr }));
    });
    for (const code of ["UNKNOWN_OP", "UNKNOWN_FIELD"] as const) {
      f.hooks.old = code;
      const outdated = await run();
      assert.equal(outdated.code, 2);
      assert.match(JSON.parse(outdated.stdout).error.message, /Restart the background service/);
      assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0);
    }
    f.hooks.old = undefined;
    f.hooks.disconnectReview = () => { f.spaces.set(disconnectSpace, [agent("life-1"), { ...agent("life-2"), name: "arrived" }]); };
    const changed = await run();
    assert.equal(changed.code, 2);
    assert.match(changed.stderr, /helper/); assert.doesNotMatch(changed.stderr, /arrived/);
    assert.match(JSON.parse(changed.stdout).error.message, /arrived/);
    assert.equal(f.effects.disconnects, 0);
    f.hooks.disconnectReview = undefined;
    const control = await run();
    assert.equal(control.code, 0); assert.match(control.stderr, /arrived/);
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 2);
  });
  return "unknown_refusals=1 older_refusals=2 changed_refusals=1 stops=0 disconnects=0; control stops=2 disconnects=1";
});

await cell("terminal space removal sends the agents it showed", async () => {
  await fixture(usual, async f => {
    const args = [cli, "daemon", "service-disconnect", "--space", disconnectSpace];
    const terminal = spawnPty(process.execPath, args, { name: "xterm", cols: 120, rows: 24, env: process.env });
    let output = "", answered = false;
    const code = await new Promise<number | null>(resolve => {
      const timer = setTimeout(() => { terminal.kill(); resolve(null); }, 20_000);
      terminal.onData(chunk => {
        output += chunk;
        if (!answered && output.includes("Remove this space?")) {
          answered = true;
          terminal.write("y\r");
        }
      });
      terminal.onExit(({ exitCode }) => { clearTimeout(timer); resolve(exitCode); });
    });
    assert.equal(code, 0); assert.ok(answered); assert.match(output, /helper \(claude\)/);
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 1);
  });
  return "confirmed=1 stops=1 disconnects=1";
});

async function askBridge(f: Fixture, body: Record<string, unknown>) {
  const output = new PassThrough();
  let raw = "";
  output.on("data", chunk => { raw += String(chunk); });
  await runDesktopBridge({ version: "0.221.0", resolveTarget: () => ({ paths: f.paths, home: f.home }),
    input: Readable.from([JSON.stringify(body) + "\n"]), output });
  return JSON.parse(raw.trim());
}

type Damage = NonNullable<Fixture["hooks"]["damage"]>;
const damages: [string, Damage][] = [
  ["no list", ({ agents: _, ...review }) => review],
  ["a word for the list", review => ({ ...review, agents: "none" })],
  ["an agent without an id", review => ({ ...review, agents: [{ name: "helper", application: "claude" }] })],
  ["an agent without a name", review => ({ ...review, agents: [{ id: "life-1", application: "claude" }] })],
  ["the same agent twice", review => ({ ...review, agents: [review.agents, review.agents].flat() })],
  ["another space", review => ({ ...review, space: "beta" })],
];
await cell("an incomplete list is a failure, and only an explicit null is a list that could not be read", async () => {
  await fixture(usual, async f => {
    const ask = { op: "service-disconnect-review", space: disconnectSpace } as const;
    const remove = { op: "service-disconnect" as const, space: disconnectSpace, reviewed: { agents: [] as string[] } };
    for (const [label, damage] of damages) {
      f.hooks.damage = damage;
      assert.deepEqual((await askBridge(f, ask)).error, { code: "BAD_REPLY", outcome: "refused", message: DISCONNECT_REVIEW_UNREADABLE }, label);
      const read = await serviceViaDaemon({ paths: f.paths, ...ask });
      assert.ok(!read.ok && read.code === "BAD_REPLY" && read.message === DISCONNECT_REVIEW_UNREADABLE, label);
      assert.deepEqual((await askBridge(f, remove)).error, { code: "REVIEW_REQUIRED", outcome: "refused", message: "The running agents changed. Check the list again." }, label);
      const refused = await serviceViaDaemon({ paths: f.paths, ...remove });
      assert.ok(!refused.ok && refused.code === "REVIEW_REQUIRED" && !("review" in refused), label);
    }
    f.hooks.damage = review => ({ ...review, agents: null });
    const { custody } = (await askBridge(f, ask)).result;
    assert.match(custody, /^[0-9a-f]{64}$/);
    const unknown = { kind: "service-disconnect-review", space: disconnectSpace, agents: null, custody };
    assert.deepEqual((await askBridge(f, ask)).result, unknown);
    assert.deepEqual(await serviceViaDaemon({ paths: f.paths, ...ask }), { ok: true, result: unknown });
    assert.deepEqual((await askBridge(f, remove)).error.review, unknown);
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0);
    f.hooks.damage = undefined;
    assert.equal((await askBridge(f, ask)).result.agents.length, 1);
    const control = await askBridge(f, { ...remove, reviewed: { agents: ["life-1"] } });
    assert.ok(control.ok); assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 1);
  });
  return `incomplete=${damages.length} readers=2 explicit_null=1 stops=0 disconnects=0; control stops=1 disconnects=1`;
});

await cell("the window bridge sends a fresh refusal without process fields", async () => {
  await fixture(usual, async f => {
    const bridge = (body: Record<string, unknown>) => askBridge(f, body);
    const shown = await bridge({ op: "service-disconnect-review", space: disconnectSpace });
    const { custody, ...review } = shown.result;
    assert.match(custody, /^[0-9a-f]{64}$/);
    assert.deepEqual(review, { kind: "service-disconnect-review", space: disconnectSpace, agents: [{ id: "life-1", name: "helper", application: "claude" }] });
    f.spaces.set(disconnectSpace, [agent("life-2")]);
    const request = { op: "service-disconnect", space: disconnectSpace, reviewed: { agents: ["life-1"] } };
    const refused = await bridge(request);
    assert.deepEqual(refused.error, { code: "REVIEW_REQUIRED", message: "The running agents changed. Check the list again.", outcome: "refused",
      review: { ...shown.result, agents: [{ id: "life-2", name: "helper", application: "claude" }] } });
    assert.equal(f.effects.disconnects, 0); assert.equal(f.effects.stops, 0);
    const control = await bridge({ ...request, reviewed: { agents: ["life-2"] } });
    assert.ok(control.ok); assert.equal(control.result.state, "disconnected");
    assert.equal(f.effects.disconnects, 1); assert.equal(f.effects.stops, 1);
  });
  return "refusals=1 stops=0 disconnects=0; control stops=1 disconnects=1";
});

emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
