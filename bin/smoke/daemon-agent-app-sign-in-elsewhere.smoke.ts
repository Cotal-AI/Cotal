/** The local daemon socket, the real sign-in worker, and two provider stand-ins. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { checkedHarnessInstall } from "@cotal-ai/workspace";
import { withAppChange } from "../daemon/agent-app-admission.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import type { DaemonResponse } from "../daemon/protocol.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS } from "../daemon/worker-protocol.js";
import { serveDaemon } from "../daemon/server.js";
import { routedSignInWorker } from "./_routed-sign-in-worker.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();
const version = "0.0.0-test";
const deviceUrl = "https://auth.openai.com/codex/device";
const home = mkdtempSync(join(tmpdir(), "codex-elsewhere-"));
const paths = daemonPathsFor(join(home, "daemon"), { XDG_RUNTIME_DIR: home });
const fixtures = join(home, ".local", "bin");
const logs: string[] = [];
const replies: string[] = [];
let secret = "";
let successReplies = 0;
const byRun = (name: string) => join(home, name);

const codex = `#!${process.execPath}
const { randomBytes } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const readline = require('node:readline');
const path = name => process.env.HOME + '/' + name;
const mode = readFileSync(path('mode'), 'utf8');
const [command, sub] = process.argv.slice(2);
appendFileSync(path('args'), JSON.stringify(process.argv.slice(2)) + '\\n');
appendFileSync(path('env'), JSON.stringify(process.env) + '\\n');
if (command === '--version') { console.log(mode === 'old' ? 'codex-cli 0.117.0' : 'codex-cli 0.118.0'); process.exit(0); }
if (command === 'login' && sub === 'status') {
  if (mode === 'look') { appendFileSync(path('status-calls'), 'x'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); }
  if (existsSync(path('signed-in'))) { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.error('Not logged in'); process.exit(1);
}
if (command !== 'app-server' || sub !== '--listen' || process.argv[4] !== 'stdio://') process.exit(3);
writeFileSync(path('provider.pid'), String(process.pid));
const loginId = 'c0de0000-0000-4000-8000-000000000001';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let initialized = false;
let started = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  if (jsonrpc !== '2.0') process.exit(6);
  appendFileSync(path('methods'), method + '\\n');
  if (method === 'initialize') send({ id, result: { userAgent: 'test' } });
  if (method === 'initialized') initialized = true;
  if (method === 'account/login/start') {
    if (!initialized || started || params.type !== 'chatgptDeviceCode') process.exit(4);
    started = true;
    if (mode === 'unknown') return send({ id, error: { code: -32601, message: 'Unknown method' } });
    if (mode === 'disabled') return send({ id, error: { code: -32600, message: 'device code login is not enabled for this Codex server.' } });
    const raw = randomBytes(4).toString('hex').toUpperCase();
    const userCode = raw.slice(0, 4) + '-' + raw.slice(4);
    const verificationUrl = mode === 'wrong-host' ? 'https://other.invalid/codex/device' : ['https://auth.openai.com', 'codex', 'device'].join('/');
    process.stderr.write(userCode + ' ' + verificationUrl + '\\n');
    if (mode === 'hold-approval') return;
    send({ id, result: { type: 'chatgptDeviceCode', loginId, userCode: mode === 'bad-code' ? userCode + '\\n' : userCode, verificationUrl } });
    if (mode === 'success' || mode === 'signed-out') {
      send({ method: 'account/login/completed', params: { loginId: '00000000-0000-0000-0000-000000000000', success: false } });
      if (mode === 'success') writeFileSync(path('signed-in'), '');
      send({ method: 'account/login/completed', params: { loginId, success: true } });
    }
  }
  if (method === 'account/login/cancel') {
    if (!started || params.loginId !== loginId) process.exit(5);
    if (mode !== 'timeout') send({ id, result: { status: 'canceled' } });
  }
});
`;

function request(fields: Record<string, unknown>, onProgress?: (frame: DaemonResponse) => Promise<void>): Promise<DaemonResponse> {
  const id = randomUUID();
  const socket = createConnection(paths.socket);
  let action: Promise<void> | undefined;
  return new Promise((resolve, reject) => {
    const frames = createInterface({ input: socket });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("No terminal reply from the service")); }, 15_000);
    const done = () => { clearTimeout(timer); frames.close(); socket.destroy(); };
    socket.once("error", error => { done(); reject(error); });
    socket.once("connect", () => socket.write(`${JSON.stringify({ v: 1, id, appVersion: version, ...fields })}\n`));
    frames.on("line", line => {
      replies.push(line);
      const frame = JSON.parse(line) as DaemonResponse;
      if (frame.id !== id) { done(); reject(new Error("Unmatched daemon reply")); return; }
      if ("event" in frame) {
        action ??= onProgress?.(frame);
        void action?.catch(reject);
        return;
      }
      done();
      void Promise.resolve(action).then(() => resolve(frame), reject);
    });
  });
}

const hasError = (frame: DaemonResponse, code: string, message: RegExp) => !frame.ok && frame.error.code === code && message.test(frame.error.message);
const signedIn = (frame: DaemonResponse) => frame.ok && "result" in frame && "app" in frame.result && frame.result.app.state === "signed-in";
const start = { op: "agent-app-sign-in", name: "codex", elsewhere: true };
const look = { op: "agent-app-sign-out", name: "codex", check: true };
const methods = () => existsSync(byRun("methods")) ? readFileSync(byRun("methods"), "utf8").trim().split("\n") : [];
const gone = () => {
  if (!existsSync(byRun("provider.pid"))) return false;
  try { process.kill(Number(readFileSync(byRun("provider.pid"), "utf8")), 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
};

function mode(name: string) {
  for (const leaf of ["methods", "provider.pid", "signed-in"]) rmSync(byRun(leaf), { force: true });
  writeFileSync(byRun("mode"), name);
}

async function until(read: () => boolean | Promise<boolean>, description: string) {
  const deadline = Date.now() + 5000;
  while (!await read()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(20);
  }
}

async function startOnSocket(fields: Record<string, unknown> = start) {
  const socket = createConnection(paths.socket);
  await once(socket, "connect");
  // A refused second change of the same app waits up to five seconds first, and this connection is silent for that long.
  socket.setTimeout(20_000, () => socket.destroy());
  const reader = createInterface({ input: socket });
  const frames = reader[Symbol.asyncIterator]();
  const id = randomUUID();
  socket.write(`${JSON.stringify({ v: 1, id, appVersion: version, ...fields })}\n`);
  return { socket, async next() {
    const next = await frames.next();
    assert.ok(!next.done, "the requesting connection must receive a reply");
    const frame = JSON.parse(next.value) as DaemonResponse;
    assert.equal(frame.id, id);
    return frame;
  }, async close() {
    if (socket.closed) return;
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
    reader.close();
  } };
}

async function disconnectWaiting(kind: string, beforeFrame: boolean) {
  mode(beforeFrame ? "hold-approval" : "cancel");
  const first = await startOnSocket();
  try {
    await until(() => methods().includes("account/login/start"), "the first login to start");
    if (!beforeFrame) {
      const frame = await first.next();
      assert.ok(frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.attempt);
    }
    await first.close();
    const lockFree = () => withAppChange(paths, "codex", async () => true).catch(() => false);
    try { await until(async () => gone() && await lockFree(), "the disconnected login to exit and free its lock"); }
    catch (error) {
      console.log(`  COUNT disconnect_silent mode=${kind} login_gone=${Number(gone())} lock_free=${Number(await lockFree())}`);
      // Reap the stand-in on a failed assertion without letting it send an approval.
      if (!gone()) process.kill(Number(readFileSync(byRun("provider.pid"), "utf8")), "SIGKILL");
      await until(lockFree, "the failed cell's lock to be released");
      check(`${kind}: close while the provider stays silent`, false, error);
      return;
    }
    if (beforeFrame) console.log(`  COUNT disconnect_silent mode=${kind} login_gone=1 lock_free=1`);
    mode("success");
    check(`${kind}: close ${beforeFrame ? "before" : "after"} the first frame kills that login, frees its lock, and admits the next sign-in`, signedIn(await request(start)) && gone());
  } finally { await first.close(); }
}

async function disconnectControls(kind: string) {
  mode("success");
  const completed = await startOnSocket();
  try {
    const progress = await completed.next();
    assert.ok(progress.ok && "event" in progress && progress.event === "agent-app-progress");
    const end = await completed.next();
    await completed.close();
    check(`${kind}: closing after the result leaves the completed sign-in alone`, signedIn(end) && gone() && !methods().includes("account/login/cancel"));
  } finally { await completed.close(); }

  mode("cancel");
  const waiting = await startOnSocket();
  let other: ReturnType<typeof createConnection> | undefined;
  try {
    const frame = await waiting.next();
    assert.ok(frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.attempt);
    other = createConnection(paths.socket);
    await once(other, "connect");
    const closed = once(other, "close");
    other.destroy();
    await closed;
    const blocked = await request(start);
    check(`${kind}: closing another connection leaves the requesting login running`, !gone() && hasError(blocked, "LIFECYCLE_BLOCKED", /^Wait for the current change to finish, then try again\.$/));
    await request({ op: "agent-app-sign-in-cancel", attempt: frame.attempt });
    await waiting.next();
  } finally {
    other?.destroy();
    await waiting.close();
  }
}

/** A look asks Codex about its own sign-in, then about the agents' profiles, eight at a time, and once more for the row. */
async function lookWaiting(kind: string) {
  mode("look");
  const space = join(paths.state, "daemon", "space.look"), asked = () => existsSync(byRun("status-calls")) ? readFileSync(byRun("status-calls"), "utf8").length : 0;
  rmSync(byRun("status-calls"), { force: true });
  for (let n = 0; n < 12; n++) mkdirSync(join(space, "manager", ".cotal", "codex", `agent-${n}`), { recursive: true, mode: 0o700 });
  const waited = await request(look);
  const every = asked();
  check(`${kind}: a look that is waited for asks about every profile and the row`, waited.ok && "result" in waited && "signOut" in waited.result && every === 14, [every, waited]);
  rmSync(byRun("status-calls"), { force: true });
  const left = await startOnSocket(look);
  try {
    await until(() => asked() >= 9, "the first eight profiles to be read");
    await left.close();
    await delay(4000);
    check(`${kind}: a look asks nothing more once nobody waits for it`, asked() === 9, asked());
  } finally { await left.close(); rmSync(space, { recursive: true }); }
}

async function olderWorkerDisconnect() {
  let disconnectMessages = 0;
  const daemon = await serveDaemon({ paths, sessionDir: paths.state, version, stopAllowed: async () => true,
    worker: (opts, home, services, notify) => routedSignInWorker(opts, home, services, notify, 4, message => {
      if (message.kind === "request-disconnected") disconnectMessages++;
    }),
  });
  mode("cancel");
  let current: Awaited<ReturnType<typeof startOnSocket>> | undefined;
  try {
    await daemon.workerReady;
    current = await startOnSocket();
    const frame = await current.next();
    assert.ok(frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.attempt);
    await current.close();
    const blocked = await request(start);
    check("a protocol-4 worker gets no disconnect message and keeps its sign-in", disconnectMessages === 0 && !gone()
      && hasError(blocked, "LIFECYCLE_BLOCKED", /^Wait for the current change to finish, then try again\.$/));
    await request({ op: "agent-app-sign-in-cancel", attempt: frame.attempt });
    await until(gone, "the explicit cancel to reap the older worker's login");
  } finally { await current?.close(); await daemon.close(); }
}

async function cancellationCases() {
  mode("cancel");
  let cancelled = false;
  const result = await request(start, async frame => {
    if (!frame.ok || !("event" in frame) || frame.event !== "agent-app-progress" || !frame.approval) return;
    const cancel = await request({ op: "agent-app-sign-in-cancel", attempt: frame.attempt });
    cancelled = cancel.ok && "result" in cancel && "outcome" in cancel.result && cancel.result.outcome === "cancelled" && gone();
  });
  check("cancel asks Codex to cancel and replies after exit", cancelled && methods().at(-1) === "account/login/cancel"
    && hasError(result, "USAGE_INVALID", /cancelled/));

  mode("timeout");
  const setTimer = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.setTimeout = Object.assign((callback: () => void, ms: number, ...args: unknown[]) => {
    const invoke = () => Reflect.apply(callback, undefined, args);
    if (ms === AGENT_APP_SIGN_IN_TIMEOUT_MS) expire = invoke;
    return setTimer(invoke, ms);
  }, { __promisify__: setTimer.__promisify__ }) as typeof setTimeout;
  let timeout: DaemonResponse;
  try {
    timeout = await request(start, async () => {
      if (!expire) throw new Error("The sign-in did not schedule its deadline");
      expire();
    });
  } finally { globalThis.setTimeout = setTimer; }
  check("the ten-minute limit sends a cancel and stops a non-answering Codex", hasError(timeout, "OPERATION_FAILED", /10 minutes/)
    && methods().at(-1) === "account/login/cancel" && gone());
}

async function providerCases() {
  mode("success");
  const result = await request(start, async frame => {
    if (frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.approval) secret = frame.approval.userCode;
  });
  successReplies = replies.length;
  check("Codex completes with a fresh signed-in status", signedIn(result) && gone());
  const progress = replies.map(line => JSON.parse(line) as DaemonResponse).filter(frame => "event" in frame);
  const [approval] = progress;
  check("one approval frame contains the expected link, code and attempt", progress.length === 1 && approval?.event === "agent-app-progress"
    && approval.approval?.kind === "device-code" && approval.approval.url === deviceUrl && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(secret)
    && typeof approval.attempt === "string" && approval.attempt.length === 22);

  mode("signed-out");
  check("completion without a signed-in status fails", hasError(await request(start), "OPERATION_FAILED", /did not report that it was signed in/) && gone());
  for (const name of ["wrong-host", "bad-code"]) {
    mode(name);
    const before = replies.length;
    check(`${name} is rejected without a progress frame`, hasError(await request(start), "OPERATION_FAILED", /invalid sign-in link or code/)
      && replies.length === before + 1 && methods().at(-1) === "account/login/cancel" && gone());
  }
  mode("old");
  check("an older Codex is refused before app-server starts", hasError(await request(start), "UNSUPPORTED", /0\.118\.0/) && methods().length === 0 && !existsSync(byRun("provider.pid")));
  mode("unknown");
  check("an unknown method is refused as unsupported", hasError(await request(start), "UNSUPPORTED", /0\.118\.0/) && gone());
  mode("disabled");
  check("disabled device sign-in names the ChatGPT setting", hasError(await request(start), "UNSUPPORTED", /ChatGPT security settings/) && gone());
  check("Claude Code is refused before any Claude process starts", hasError(await request({ ...start, name: "claude" }), "UNSUPPORTED", /does not support/)
    && !existsSync(byRun("claude-started")));
  check("elsewhere must be true when present", hasError(await request({ ...start, elsewhere: false }), "BAD_FIELD", /elsewhere/));

  mode("success");
  const gate = openSync(join(paths.state, "agent-app-codex.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const held = lockExclusiveNb(gate);
    for (const [kind, body] of [["sign-in", start], ["setup", { op: "agent-app-setup", name: "codex" }], ["update", { op: "agent-app-update", name: "codex" }]] as const) {
      const busy = await request(body);
      check(`${kind} during another change of the same app asks the person to wait and starts nothing`, held && hasError(busy, "LIFECYCLE_BLOCKED", /^Wait for the current change to finish, then try again\.$/)
        && !busy.ok && busy.error.detail?.cause === "APP_CHANGE_RUNNING" && !existsSync(byRun("provider.pid")));
    }
  } finally { closeSync(gate); }
}

function scan() {
  let files = 0, leaked = false;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      if (!entry.isFile()) continue;
      files++;
      const bytes = readFileSync(path);
      if (bytes.includes(secret) || bytes.includes(deviceUrl)) leaked = true;
    }
  };
  walk(home);
  const approvalLines = replies.filter((line, i) => line.includes(secret) || (i < successReplies && line.includes(deviceUrl)));
  const urlReplies = replies.filter(line => line.includes(deviceUrl));
  const urlApprovals = urlReplies.every(line => {
    const frame = JSON.parse(line) as DaemonResponse;
    return frame.ok && "event" in frame && frame.event === "agent-app-progress" && frame.approval?.url === deviceUrl;
  });
  for (const line of logs) if (line.includes(secret) || line.includes(deviceUrl)) leaked = true;
  console.log(`  COUNT scanned=${files + replies.length + logs.length} files=${files} replies_and_progress=${replies.length} log_lines=${logs.length}`);
  check("approval values exist only in the requesting progress frame", secret.length > 0 && !leaked && approvalLines.length === 1
    && approvalLines[0]!.includes(secret) && approvalLines[0]!.includes(deviceUrl) && urlApprovals);
}

async function main() {
  mkdirSync(fixtures, { recursive: true, mode: 0o700 });
  mkdirSync(paths.state, { mode: 0o700 });
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, { HOME: home, COTAL_HOME: home, PATH: `${fixtures}:/usr/bin:/bin`, XDG_RUNTIME_DIR: home,
    TMPDIR: home, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"), ...smokeTelemetryOff });
  for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(byRun(profile), `export PATH="${process.env.PATH}"\n`, { mode: 0o600 });
  writeFileSync(join(fixtures, "codex"), codex, { mode: 0o700 });
  writeFileSync(join(fixtures, "claude"), '#!/bin/sh\n: > "$HOME/claude-started"\nexit 9\n', { mode: 0o700 });
  const known = checkedHarnessInstall("test", ["codex"], {
    title: "Test", maker: "Test", installers: { linux: { script: "https://example.test/x", shell: "sh", binDir: "~/.local/bin" } },
    signIn: { status: ["codex", "status"], login: ["codex", "login"], elsewhere: { kind: "device-code", argv: ["codex", "app-server"] } },
  });
  check("the elsewhere declaration and command are frozen", Object.isFrozen(known.signIn?.elsewhere) && Object.isFrozen(known.signIn?.elsewhere?.argv));
  const daemon = await serveDaemon({ paths, sessionDir: paths.state, version, stopAllowed: async () => true, log: line => logs.push(line) });
  try {
    await providerCases();
    await cancellationCases();
    await disconnectWaiting("direct", false);
    await disconnectWaiting("direct", true);
    await disconnectControls("direct");
    await lookWaiting("direct");
  } finally { await daemon.close(); }
  const owner = await serveDaemon({ paths, sessionDir: paths.state, version, stopAllowed: async () => true, log: line => logs.push(line), worker: routedSignInWorker });
  try {
    await owner.workerReady;
    await disconnectWaiting("owner", false);
    await disconnectWaiting("owner", true);
    await disconnectControls("owner");
    await lookWaiting("owner");
  } finally { await owner.close(); }
  await olderWorkerDisconnect();
  scan();
}

try { await main(); }
finally { rmSync(home, { recursive: true, force: true }); }
finish();
