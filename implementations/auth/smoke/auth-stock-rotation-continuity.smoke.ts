/**
 * Observe the stock user-auth service restart through the operator's real controller commands.
 * The suite measures every authority surface continuously and reports losses without grading them.
 *
 * Run: pnpm smoke:auth-stock-rotation-continuity:live (nats-server on PATH)
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { bearer } from "better-auth/plugins/bearer";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { jwt } from "better-auth/plugins/jwt";
import { toNodeHandler } from "better-auth/node";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { decode, encodeAccount, encodeUser, type Account } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connzRequestSubject, credsFromJwt, newIdentity, pushAccountClaim, standaloneConnectOpts } from "@cotal-ai/core";
import {
  assertSmokeSandboxDown,
  createSuite,
  freePort,
  privateUserHome,
  recordSmokeSandbox,
} from "@cotal-ai/smoke-kit";
import { getSpaceAuth, readSystemSigningSeed, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import {
  establishIdpSession,
  fetchIdpJwt,
  loadAuthServiceInfo,
  loadCalloutAuth,
  type IdpSession,
} from "../src/index.js";
import { approveDevice } from "./_device-approval.js";

type Phase = "before" | "during" | "after";
type ProbeResult = { ok: boolean; servedLate?: boolean; reason?: string };
type ServiceStatusDocument = { result?: { observedProcess?: unknown; pid?: unknown } };

interface ProbeStats {
  attempts: number;
  succeeded: number;
  failed: number;
  servedLate: number;
  longestFailureMs: number;
  failureSince?: number;
  lastFailureAt?: number;
  previousFailed: boolean;
  lastSuccessAt?: number;
  phaseAttempts: Record<Phase, number>;
  phaseCompleted: Record<Phase, number>;
  phaseFailures: Record<Phase, number>;
  notRunReason?: string;
}

interface Probe {
  name: string;
  run: () => Promise<ProbeResult>;
  stats: ProbeStats;
  intervalMs?: number;
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const within = async <T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms`)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
};
const EXPECTED_PROBES = ["fresh-sign-in-exchange", "fresh-bearer-dial", "preissued-bearer-dial", "held-connection-flush", "cotal-status", "cotal-ps", "jwks", "discovery"] as const;
const phases = (): Record<Phase, number> => ({ before: 0, during: 0, after: 0 });
const stats = (): ProbeStats => ({
  attempts: 0,
  succeeded: 0,
  failed: 0,
  servedLate: 0,
  longestFailureMs: 0,
  previousFailed: false,
  phaseAttempts: phases(),
  phaseCompleted: phases(),
  phaseFailures: phases(),
});

async function until(test: () => boolean | Promise<boolean>, message: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await test()) return;
    await wait(50);
  }
  throw new Error(message);
}

function closeFailureWindow(probe: Probe, endedAt: number): void {
  if (probe.stats.failureSince === undefined) return;
  probe.stats.longestFailureMs = Math.max(probe.stats.longestFailureMs, endedAt - probe.stats.failureSince);
  delete probe.stats.failureSince;
  delete probe.stats.lastFailureAt;
  probe.stats.previousFailed = false;
}

async function measure(probe: Probe, phase: Phase, gate?: Promise<void>): Promise<void> {
  const startedAt = Date.now();
  let completedAt = startedAt;
  probe.stats.attempts++;
  probe.stats.phaseAttempts[phase]++;
  try {
    await gate;
    const result = await probe.run();
    const endedAt = Date.now();
    completedAt = endedAt;
    if (!result.ok) throw new Error(result.reason ?? "probe returned false");
    probe.stats.succeeded++;
    if (result.servedLate === true) probe.stats.servedLate++;
    probe.stats.lastSuccessAt = endedAt;
    closeFailureWindow(probe, endedAt);
  } catch {
    const endedAt = Date.now();
    completedAt = endedAt;
    probe.stats.failed++;
    probe.stats.phaseFailures[phase]++;
    if (!probe.stats.previousFailed) probe.stats.failureSince = Math.max(startedAt, probe.stats.lastSuccessAt ?? startedAt);
    probe.stats.lastFailureAt = endedAt;
    probe.stats.previousFailed = true;
  } finally {
    probe.stats.phaseCompleted[phase]++;
    if (probe.stats.failureSince !== undefined) {
      const failureEnd = probe.stats.previousFailed ? completedAt : probe.stats.lastFailureAt ?? completedAt;
      probe.stats.longestFailureMs = Math.max(probe.stats.longestFailureMs, failureEnd - probe.stats.failureSince);
    }
  }
}

function printProbe(probe: Probe): void {
  const s = probe.stats;
  if (s.notRunReason !== undefined) {
    console.log(`probe ${probe.name}: not run reason=${JSON.stringify(s.notRunReason)}`);
    return;
  }
  console.log(`probe ${probe.name}: attempts=${s.attempts} succeeded=${s.succeeded} failed=${s.failed} longest unbroken failure window in ms=${s.longestFailureMs} served late=${s.servedLate}`);
}

const privateHome = privateUserHome();
const suite = createSuite();
const base = mkdtempSync(join(tmpdir(), "cotal-auth-rotation-"));
const root = join(base, "workspace");
const cotalHome = join(base, "cotal-home");
const configHome = join(base, "config");
for (const path of [root, cotalHome, configHome]) mkdirSync(path, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: configHome });
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COTAL_|CLAUDE_|ANTHROPIC_|OPENAI_|JCODE_)/i.test(key)));
const env: NodeJS.ProcessEnv = {
  ...cleanEnv,
  HOME: privateHome.dir,
  USERPROFILE: privateHome.dir,
  LOCALAPPDATA: privateHome.dir,
  COTAL_HOME: cotalHome,
  XDG_CONFIG_HOME: configHome,
  COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_TELEMETRY: "off",
  NO_COLOR: "1",
};
process.env.COTAL_HOME = cotalHome;
process.env.XDG_CONFIG_HOME = configHome;

const cliEntry = join(resolve(import.meta.dirname, "../../.."), "bin/cotal.ts");
const tsx = import.meta.resolve("tsx");
const space = `auth-rotation-${process.pid}`;
const brokerPort = await freePort();
const server = `nats://127.0.0.1:${brokerPort}`;
const stateDir = userAuthStateDir(root, space);
const secretStore = workspaceSecretStore(root);

async function cotal(args: readonly string[], timeoutMs: number): Promise<{ ok: boolean; output: string }> {
  const options = { cwd: root, env };
  assertSmokeSandboxDown(sandbox, args, options);
  const { spawn } = await import("node:child_process");
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", tsx, cliEntry, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", timedOut = false, settled = false, exited = false, exitCode: number | null = null;
    let drain: NodeJS.Timeout | undefined;
    const collect = (bytes: Buffer) => { output = (output + bytes.toString()).slice(-4 * 1024 * 1024); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const finish = (ok: boolean) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(drain); done({ ok, output }); };
    const finishAfterDrain = () => { child.stdout.destroy(); child.stderr.destroy(); finish(exitCode === 0 && !timedOut); };
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => {
      output += `\nspawn ${error.name}${error.code ? ` ${error.code}` : ""}`;
      finish(false);
    });
    child.once("exit", (code) => { exited = true; exitCode = code; drain = setTimeout(finishAfterDrain, 2_000); });
    child.once("close", (code) => finish((code ?? exitCode) === 0 && !timedOut));
    child.once("disconnect", () => { if (exited) finishAfterDrain(); });
  });
}

function serviceStatusDocument(result: { ok: boolean; output: string }): ServiceStatusDocument | undefined {
  if (!result.ok) return undefined;
  try { return JSON.parse(result.output) as ServiceStatusDocument; }
  catch { return undefined; }
}

let idpHandler: ReturnType<typeof toNodeHandler> | undefined;
const idp = createServer((request, response) => idpHandler!(request, response));
await new Promise<void>((done) => idp.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const idpBase = `${origin}/api/auth`;
const identity = betterAuth({
  baseURL: origin,
  secret: "stock-rotation-smoke-only-secret-0123456789",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [
    jwt({ jwt: { issuer: origin, audience: origin } }),
    deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === "cotal-cli" }),
    bearer(),
  ],
});
idpHandler = toNodeHandler(identity);
const signup = await identity.api.signUpEmail({
  body: { email: `rotation-${process.pid}@example.test`, password: "rotation-smoke-password", name: "Rotation Smoke" },
  returnHeaders: true,
});
const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
const approve = (userCode: string) => approveDevice({ base: idpBase, cookie, origin }, userCode);

let session: IdpSession | undefined;
let held: NatsConnection | undefined;
let stackStarted = false;
let runWorkers = false;
let currentPhase: Phase = "before";
let releaseDuring!: () => void;
const duringGate = new Promise<void>((done) => { releaseDuring = done; });
const probes: Probe[] = [];
let workerTasks: Promise<void>[] = [];

async function exchange(actor = "cli"): Promise<{ token: string; servedLate: boolean }> {
  const service = loadAuthServiceInfo(stateDir);
  if (!service) throw new Error("auth-service.json is absent");
  const tokenStartedAt = Date.now();
  const idpToken = await fetchIdpJwt(idpBase, session!.token, AbortSignal.timeout(15_000), true);
  const tokenMs = Date.now() - tokenStartedAt;
  const exchangeStartedAt = Date.now();
  const response = await fetch(`${service.url}/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify({ idpToken, actor }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json() as { token?: string; error?: string };
  if (!response.ok || typeof body.token !== "string") throw new Error(body.error ?? `exchange HTTP ${response.status}`);
  return { token: body.token, servedLate: tokenMs > 15_000 || Date.now() - exchangeStartedAt > 15_000 };
}

async function dial(bearerToken: string): Promise<boolean> {
  const startedAt = Date.now();
  const nc = await connect({
    servers: server,
    ...standaloneConnectOpts({ bearer: bearerToken, sentinelCreds: (await loadCalloutAuth(secretStore, space))!.sentinelCreds, tls: false }),
    timeout: 20_000,
    maxReconnectAttempts: 0,
    reconnect: false,
  });
  await nc.close();
  return Date.now() - startedAt > 20_000;
}

/** End the auth member through its real fatal fence: revoke its sealed scanner key in the live data
 * account claim, so the daemon exits itself and `cotal up` takes the supported dead-member path. */
async function fenceAuthScanner(): Promise<void> {
  const auth = await getSpaceAuth(secretStore, space);
  const systemSeed = await readSystemSigningSeed(secretStore, space);
  if (!auth || !systemSeed) throw new Error("the stack did not retain the authority needed to inspect its scanner");
  const identity = newIdentity();
  const signer = fromSeed(new TextEncoder().encode(systemSeed.signingSeed));
  let systemJwt: string;
  try {
    systemJwt = await encodeUser("auth-rotation-system", fromPublic(identity.id), fromPublic(systemSeed.sysPub), {
      pub: { allow: [connzRequestSubject(auth.account.pub), `$SYS.REQ.ACCOUNT.${auth.account.pub}.CLAIMS.UPDATE`] },
      sub: { allow: [`_INBOX_${identity.id}.>`] },
    }, { signer, exp: Math.floor(Date.now() / 1000) + 300 });
  } finally { signer.clear(); }
  let system: NatsConnection | undefined;
  try {
    system = await connect({
      servers: server,
      authenticator: credsAuthenticator(new TextEncoder().encode(credsFromJwt(systemJwt, identity))),
      inboxPrefix: `_INBOX_${identity.id}`,
      reconnect: false,
    });
    const reply = (await system.request(connzRequestSubject(auth.account.pub), new TextEncoder().encode(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 5_000 }))
      .json<{ server?: { id?: string }; data?: { connections?: Array<{ name?: string; authorized_user?: string }> } }>();
    const scanner = reply.data?.connections?.find((row) => row.name === `cotal:auth-scan:${space}`)?.authorized_user;
    const serverId = reply.server?.id;
    if (!scanner || !serverId) throw new Error("the broker did not report the auth scanner connection");
    const firstSecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) <= firstSecond) await wait(20);
    const original = decode<Account>(auth.account.jwt);
    const operator = fromSeed(new TextEncoder().encode(auth.operator.seed));
    let claim: string;
    try {
      claim = await encodeAccount(original.name, fromPublic(auth.account.pub), {
        ...original.nats,
        revocations: { ...(original.nats.revocations ?? {}), [scanner]: Math.floor(Date.now() / 1000) },
      }, { signer: operator });
    } finally { operator.clear(); }
    await pushAccountClaim(system, { accountJwt: claim, expectedServerIds: [serverId], maxWaitMs: 5_000 });
  } finally {
    await system?.close();
  }
}

try {
  const created = await cotal(["space", "create", space, "--root", root], 15_000);
  if (!created.ok) throw new Error(`space create failed: ${created.output.slice(-500)}`);
  stackStarted = true;
  const started = await cotal([
    "up", "--user-auth", "--idp", idpBase, "--auth-timeout", "3", "--detach", "--no-manager",
    "--server", server, "--space", space, "--account-resolver", "full",
  ], 120_000);
  if (!started.ok) throw new Error(`cotal up failed: ${started.output.slice(-1000)}`);
  const oldInfo = loadAuthServiceInfo(stateDir);
  if (!oldInfo) throw new Error("the initial auth service did not publish readiness");

  const established = await establishIdpSession({ dir: cotalHome, idpUrl: idpBase, clientId: "cotal-cli", onPrompt: (prompt) => approve(prompt.userCode) });
  session = established.session;
  for (const actor of ["cli", "dial_fresh", "dial_preissued"]) {
    const granted = await cotal(["actor", "grant", actor, "--sub", established.sub, "--full", "--scope", "spawn,run,tags,role:default,admin", "--space", space], 15_000);
    if (!granted.ok) throw new Error(`actor grant for ${actor} failed: ${granted.output.slice(-500)}`);
  }
  const managerUp = await cotal(["up", "--space", space], 120_000);
  if (!managerUp.ok) throw new Error(`the signed-in stack did not start its Manager: ${managerUp.output.slice(-1000)}`);
  const probeStatus = await cotal(["status", "--components", "--space", space], 30_000);
  const probePs = await cotal(["ps", "--space", space, "--json"], 30_000);
  if (!probeStatus.ok || !/^  manager {9,}serving /m.test(probeStatus.output) || !probePs.ok)
    throw new Error(`status/ps baseline failed: ${`${probeStatus.output}\n${probePs.output}`.slice(-1000)}`);
  const preissuedBearers: string[] = [];
  for (let i = 0; i < 60; i++) preissuedBearers.push((await exchange("dial_preissued")).token);
  let preissuedIndex = 0;
  const sentinelCreds = (await loadCalloutAuth(secretStore, space))?.sentinelCreds;
  if (!sentinelCreds) throw new Error("the callout sentinel credential was not stored");
  held = await connect({ servers: server, ...standaloneConnectOpts({ bearer: preissuedBearers[preissuedIndex++]!, sentinelCreds, tls: false }), timeout: 20_000, maxReconnectAttempts: 0 });

  const loopbackHttp = (path: string) => async (): Promise<ProbeResult> => {
    const service = loadAuthServiceInfo(stateDir);
    if (!service) throw new Error("auth-service.json is absent");
    const startedAt = Date.now();
    const response = await fetch(`${service.url}${path}`, { signal: AbortSignal.timeout(15_000) });
    await response.arrayBuffer();
    return { ok: response.ok, servedLate: Date.now() - startedAt > 15_000, ...(!response.ok ? { reason: `HTTP ${response.status}` } : {}) };
  };
  const discovery = async (): Promise<ProbeResult> => {
    const service = loadAuthServiceInfo(stateDir);
    if (!service) throw new Error("auth-service.json is absent");
    if (service.publicUrl === undefined) throw new Error("the stock controller auth member has no public discovery face");
    const startedAt = Date.now();
    const response = await fetch(`${service.publicUrl}/.well-known/cotal-mesh`, { signal: AbortSignal.timeout(15_000) });
    await response.arrayBuffer();
    return { ok: response.ok, servedLate: Date.now() - startedAt > 15_000, ...(!response.ok ? { reason: `HTTP ${response.status}` } : {}) };
  };
  const commandProbe = (args: readonly string[]) => async (): Promise<ProbeResult> => {
    const startedAt = Date.now();
    const result = await cotal(args, 30_000);
    return { ok: result.ok, servedLate: Date.now() - startedAt > 5_000, ...(!result.ok ? { reason: result.output.slice(-200) } : {}) };
  };
  const statusProbe = async (): Promise<ProbeResult> => {
    const startedAt = Date.now();
    const result = await cotal(["status", "--components", "--space", space], 30_000);
    const serving = /^  manager {9,}serving /m.test(result.output);
    return { ok: result.ok && serving, servedLate: Date.now() - startedAt > 5_000,
      ...(!result.ok || !serving ? { reason: result.output.slice(-200) } : {}) };
  };
  probes.push(
    { name: "fresh-sign-in-exchange", stats: stats(), run: async () => { const result = await exchange(); return { ok: true, servedLate: result.servedLate }; } },
    { name: "fresh-bearer-dial", stats: stats(), intervalMs: 1_000, run: async () => { const exchanged = await exchange("dial_fresh"); return { ok: true, servedLate: exchanged.servedLate || await dial(exchanged.token) }; } },
    { name: "preissued-bearer-dial", stats: stats(), intervalMs: 1_000, run: async () => {
      const bearerToken = preissuedBearers[preissuedIndex++];
      if (!bearerToken) throw new Error("pre-issued bearer pool exhausted");
      return { ok: true, servedLate: await dial(bearerToken) };
    } },
    { name: "held-connection-flush", stats: stats(), run: async () => { const startedAt = Date.now(); await within(held!.flush(), 15_000, "held flush"); return { ok: true, servedLate: Date.now() - startedAt > 5_000 }; } },
    { name: "cotal-status", stats: stats(), run: statusProbe },
    { name: "cotal-ps", stats: stats(), run: commandProbe(["ps", "--space", space, "--json"]) },
    { name: "jwks", stats: stats(), run: loopbackHttp("/jwks") },
    { name: "discovery", stats: loadAuthServiceInfo(stateDir)?.publicUrl === undefined
      ? { ...stats(), notRunReason: "the stock controller auth member has no public face, and discovery is not served on its loopback face" }
      : stats(), run: discovery },
  );

  const runnable = probes.filter((probe) => probe.stats.notRunReason === undefined);
  await Promise.all(runnable.map((probe) => measure(probe, "before")));
  // An intentional `service stop stack-auth` records the member stopped and bare `up` correctly
  // refuses to reinterpret it as a crash. Fence the live scanner instead: this is the daemon's real
  // fatal boundary, and `cotal up` is the documented supported recovery for that dead member.
  const memberStatus = await cotal(["service", "status", "stack-auth", "--space", space, "--json"], 15_000);
  const memberDocument = serviceStatusDocument(memberStatus);
  if (memberDocument?.result?.observedProcess !== "running" || memberDocument.result.pid !== oldInfo.pid)
    throw new Error("the running stack-auth service record did not identify the discovery process");
  runWorkers = true;
  workerTasks = runnable.map(async (probe) => {
    for (;;) {
      const phase = currentPhase;
      await measure(probe, phase, phase === "during" ? duringGate : undefined);
      if (!runWorkers) break;
      await wait(probe.intervalMs ?? 50);
    }
  });
  await until(() => runnable.every((probe) => probe.stats.phaseCompleted.before > 1), "not every runnable probe completed a continuous pre-rotation sample");
  currentPhase = "during";
  await until(() => runnable.every((probe) => probe.stats.phaseAttempts.during > 0), "not every runnable probe entered the restart window");
  releaseDuring();
  await fenceAuthScanner();
  await until(async () => {
    const observed = await cotal(["service", "status", "stack-auth", "--space", space, "--json"], 15_000);
    const document = serviceStatusDocument(observed);
    return document !== undefined && document.result?.observedProcess !== "running" && loadAuthServiceInfo(stateDir) === undefined;
  },
    "the recorded auth process did not end and remove its readiness file", 30_000);
  const restarted = await cotal(["up", "--space", space], 120_000);
  if (!restarted.ok) {
    throw new Error(`the operator stack up failed: ${restarted.output.slice(-1000)}`);
  }
  await until(() => {
    const next = loadAuthServiceInfo(stateDir);
    return next !== undefined && next.pid !== oldInfo.pid && next.cap !== oldInfo.cap;
  }, "the replacement auth process did not publish its own readiness");
  const newInfo = loadAuthServiceInfo(stateDir)!;
  currentPhase = "after";
  for (const probe of runnable) probe.stats.phaseAttempts.after = 0;
  await until(() => runnable.every((probe) => probe.stats.phaseCompleted.after > 0), "not every runnable probe completed after replacement readiness");
  runWorkers = false;
  await Promise.all(workerTasks);

  for (const probe of probes) {
    closeFailureWindow(probe, probe.stats.lastFailureAt ?? Date.now());
    printProbe(probe);
  }
  const notRun = probes.filter((probe) => probe.stats.notRunReason !== undefined);
  suite.check("the running stack recovered its dead auth member through cotal up", restarted.ok, restarted.output.slice(-1000));
  suite.check("a new auth process alone proved replacement readiness", newInfo.pid !== oldInfo.pid && newInfo.cap !== oldInfo.cap,
    { oldPid: oldInfo.pid, newPid: newInfo.pid });
  suite.check("every runnable probe completed attempts before, during and after the restart",
    runnable.every((probe) => (["before", "during", "after"] as const).every((phase) => probe.stats.phaseCompleted[phase] > 0)),
    probes.map((probe) => ({ name: probe.name, completed: probe.stats.phaseCompleted })));
  suite.check("no probe failed before the auth member was ended", runnable.every((probe) => probe.stats.phaseFailures.before === 0),
    probes.map((probe) => ({ name: probe.name, failures: probe.stats.phaseFailures.before })));
  suite.check("every probe was measured or reported not run with a reason",
    runnable.length + notRun.length === EXPECTED_PROBES.length && notRun.every((probe) => Boolean(probe.stats.notRunReason)),
    notRun.map((probe) => ({ name: probe.name, reason: probe.stats.notRunReason })));
} catch (error) {
  runWorkers = false;
  releaseDuring();
  await Promise.allSettled(workerTasks);
  const reason = error instanceof Error ? error.message : String(error);
  for (const name of EXPECTED_PROBES) {
    if (!probes.some((probe) => probe.name === name))
      probes.push({ name, stats: { ...stats(), notRunReason: reason }, run: async () => ({ ok: false }) });
  }
  for (const probe of probes) {
    probe.stats.notRunReason ??= probe.stats.attempts === 0 ? reason : undefined;
    closeFailureWindow(probe, probe.stats.lastFailureAt ?? Date.now());
    printProbe(probe);
  }
  suite.check("the stock auth rotation measurement completed", false, reason);
} finally {
  await held?.close().catch(() => {});
  let cleaned = !stackStarted;
  if (stackStarted) {
    const stopped = await cotal(["down", "--yes", "--space", space], 120_000).catch(() => ({ ok: false, output: "cleanup command threw" }));
    const nothingStarted = /not running|nothing (?:was |to be )?stopp/i.test(stopped.output);
    cleaned = stopped.ok || nothingStarted;
    if (!cleaned) {
      console.error(`cleanup failed; private fixture retained: ${base}; ${stopped.output.slice(-500)}`);
      process.exitCode = 1;
    }
  }
  idp.closeAllConnections();
  await new Promise<void>((done) => idp.close(() => done()));
  if (cleaned) rmSync(base, { recursive: true, force: true });
  privateHome.restore();
}
suite.finish();
console.log(`AUTH_ROTATION_CONTINUITY_SENTINEL ${JSON.stringify(Object.fromEntries(probes.map((probe) => [probe.name, {
  attempts: probe.stats.attempts,
  succeeded: probe.stats.succeeded,
  failed: probe.stats.failed,
  longestFailureMs: probe.stats.longestFailureMs,
  servedLate: probe.stats.servedLate,
  phaseAttempts: probe.stats.phaseAttempts,
  phaseCompleted: probe.stats.phaseCompleted,
  phaseFailures: probe.stats.phaseFailures,
  ...(probe.stats.notRunReason !== undefined ? { notRunReason: probe.stats.notRunReason } : {}),
}])))}`);
