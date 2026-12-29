/** Which channels a hosted run may wait on when its starter signed in (SPEC 14.8), and what the wait does while the
 *  sign-in service does not answer. A real broker, sign-in service and Manager, and a stand-in for a proxy between them.
 *  Run: pnpm exec tsx implementations/auth/smoke/run-channel-read.smoke.ts */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  chatStream, chatSubject, createSpaceAuth, DEV_OWNER, epCall, EpEnvelopeError, invokeCommand, invokeKeyedRunSubmission, issuedUserCaller,
  mintAcceptedToken, mintCreds, mintGeneration, mintLifecycleUid, newIdentity, registry, resolveService,
  prepareKeyedRunSubmission, setupSpaceStreams, standaloneConnectOpts, withIssuerSession,
  type CotalMessage, type IssuedCaller, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest, type RemoteRunAdmissionResult, type RemoteRunAttemptResult,
  type RemoteRunReadRequest, type RemoteRunReadResult, type RemoteRunSubmissionResult, type RunStatusView, type RuntimeProvider,
} from "@cotal-ai/core";
import { emitSentinel, killAndAwaitExit, privateUserHome, smokeTelemetryEnv, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, homeCotalDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { persistRemoteUserEntry } from "../../cli/src/commands/meshes-add.js";
import { bootBroker } from "../../manager/smoke/_boot-broker.js";
import { hostTimerWriter } from "../../manager/smoke/_timer-writer.js";
import { Manager, managerClusterArtifacts, registerRemoteManagerAuthority } from "../../manager/src/index.js";
import * as remote from "../../manager/src/remote-authority.js";
import "../../runtime/src/index.js";
import { openAuthorityClient, remoteManagerRegistrationProof } from "../src/authority-client.js";
import { deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, revokeActor, saveIdpSession, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { actorLedgerDir } from "../src/ledger.js";
import { postManagerAuthority, runReadRefusal } from "../src/manager-authority-client.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const allowed = "build", forbidden = "private", text = "wake the run";
/** A hosted broker's limit for one message, and the time a proxy before the sign-in service gives an answer. */
const BROKER_LIMIT = 2_098_176, PROXY_MS = 15_000;
const home = mkdtempSync(join(tmpdir(), "cotal-run-read-home-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
privateUserHome();
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");

const runtime: RuntimeProvider = { kind: "runtime", name: "run-ceiling-fixture", available: () => true, create: () => ({
  kind: "run-ceiling-fixture", streamsTerminal: false, spawn: () => { throw new Error("this fixture starts no agent processes"); },
}) };
registry.register(runtime);

// Every line the Manager and the services print, to look for message text and credentials in it.
const printed: string[] = [];
const out = { log: console.log.bind(console), error: console.error.bind(console) };
for (const level of ["log", "info", "warn", "error"] as const) {
  const print = console[level].bind(console);
  console[level] = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); print(...args); };
}

let passed = 0, failed = 0;
const secrets = new Set<string>();
function safeError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  let message = error.message;
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, "[redacted]");
  message = message.replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, "[redacted credential]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted JWT]")
    .replace(/\bS[A-Z2-7]{50,}\b/g, "[redacted seed]");
  const code = error instanceof EpEnvelopeError ? ` [${error.code}]` : "";
  return `${error.name}${code}: ${message}`;
}

async function cell(name: string, check: () => Promise<void>): Promise<void> {
  try {
    await check();
    passed++;
    out.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    out.error(`  ✗ ${name} (${safeError(error)})`);
  }
}

type Client = Awaited<ReturnType<typeof managerClient>>;
async function managerClient(nc: NatsConnection, space: string, caller: IssuedCaller, instanceId?: string) {
  const service = await resolveService(nc, space, "manager", caller, {
    ...(instanceId !== undefined ? { instanceId } : {}),
    commands: ["run-start", "run-status", ...(instanceId !== undefined ? ["run-start-keyed", "run-submission-status"] : [])], deadlineMs: 10_000,
  });
  return { nc, space, caller, service, call: async (command: string, args: Record<string, unknown>) =>
    (await invokeCommand(nc, space, service, command, args, { deadlineMs: 10_000 })).reply };
}

function program(channel: string): string {
  return `const heard = await wait(message(channel(${JSON.stringify(channel)}), { matches: "^${text}$" }), { name: "heard" });
assert(heard.from.name === "poster", "received the other member's message");`;
}

function twoWaits(first: string, second: string): string {
  return `await wait(message(channel(${JSON.stringify(first)}), { matches: "^${text}$" }), { name: "first" });
${program(second)}`;
}

let posts = 0;
/** Posts one message. With `bytes` the whole payload has that size. */
async function postMessage(nc: NatsConnection, space: string, owner: string, actor: string, channel: string, words = text, bytes?: number): Promise<number> {
  const payload = (said: string): string => JSON.stringify({
    id: `m-${posts}`, ts: 1_790_000_000_000, space, channel,
    from: { id: `${owner}.${actor}`, name: "poster" }, parts: [{ kind: "text", text: said }],
  } satisfies CotalMessage);
  posts++;
  const body = payload(words);
  return (await jetstream(nc).publish(chatSubject(space, owner, actor, channel), bytes === undefined ? body : payload(words + "x".repeat(bytes - body.length)))).seq;
}

/** DeliverPolicy.New skips history. Publish only after the actual wait consumer exists. */
async function startRun(client: Client, source: string, keyed = false): Promise<string> {
  if (keyed) {
    const submission = prepareKeyedRunSubmission(client.space, client.service, mintLifecycleUid(), { source });
    const result = await invokeKeyedRunSubmission(client.nc, client.space, submission, { deadlineMs: 10_000 });
    assert.ok(result.runId, "manager.run-start-keyed must return a run id");
    return result.runId;
  }
  const started = await client.call("run-start", { source });
  assert.ok(started.ok, `manager.run-start refused [${started.error?.code}]: ${started.error?.message}`);
  const { runId } = started.data as { runId: string };
  assert.ok(runId, "run-start must return a run id");
  return runId;
}

async function observeRun(client: Client, runId: string, onRunning?: () => Promise<void>, ms = 30_000): Promise<RunStatusView> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const reply = await client.call("run-status", { runId });
    if (!reply.ok && reply.error?.code === "not-found") { await delay(50); continue; }
    assert.ok(reply.ok, `manager.run-status refused [${reply.error?.code}]: ${reply.error?.message}`);
    const view = reply.data as RunStatusView;
    if (view.status && view.status.state !== "running") return view;
    await onRunning?.();
    await delay(50);
  }
  throw new Error("run did not reach a terminal outcome");
}

/** Whether a wait of the run on the channel has its place, so that it sees what is posted now. */
type Stands = (runId: string, channel: string) => Promise<boolean>;

async function driveWait(client: Client, stands: Stands, channel: string, post: () => Promise<unknown>, keyed = false): Promise<RunStatusView> {
  const runId = await startRun(client, program(channel), keyed);
  let posted = false;
  const view = await observeRun(client, runId, async () => {
    if (!posted && await stands(runId, channel)) {
      await post();
      posted = true;
    }
  });
  assert.ok(view.status?.state !== "completed" || posted, "the run cannot complete before the fixture sends the message");
  if (!posted) await post();
  return view;
}

function waitRefusal(view: RunStatusView, channel: string): string | undefined {
  const wait = view.journal.find(row => row.kind === "step" && row.effect === "wait" && row.name === "heard" && row.state === "settled");
  if (wait?.kind !== "step") return undefined;
  const expected = `run ${view.runId} is not admitted to read channel "${channel}" (SPEC 14.8)`;
  // Only print the known admission refusal, never arbitrary endpoint or authentication errors.
  return [wait.errorMessage, view.status?.failure?.message].some(message => message?.includes(expected)) ? expected : undefined;
}

const generatedRoom = 'await conclave([], async (room) => room.channel, { name: "room" });';

async function assertGeneratedRoomDenied(client: Client, direction: "read" | "publish to"): Promise<void> {
  const view = await observeRun(client, await startRun(client, generatedRoom));
  assert.equal(view.status?.state, "failed");
  assert.ok(new RegExp(`is not admitted to ${direction} channel "conclave-[a-f0-9]{12}"`).test(view.status.failure?.message ?? ""));
}

function assertWaitCompleted(view: RunStatusView, channel: string): void {
  const refusal = waitRefusal(view, channel);
  if (refusal) console.error(`  channel wait refusal: ${refusal}`);
  assert.equal(view.status?.state, "completed", `expected a completed run, got ${view.status?.state ?? "no status"}`);
}

function assertWaitDenied(view: RunStatusView, channel: string): void {
  assert.equal(view.status?.state, "failed");
  assert.ok(waitRefusal(view, channel), "the wait must fail at the channel admission check");
}

async function assertSuppliedCeilingRefused(client: Client): Promise<void> {
  const command = client.service.commands.get("run-start");
  assert.ok(command);
  const { instanceId, epoch } = client.service.responder;
  // Send the invalid arguments with the real contract digests so the served schema is exercised.
  const validate = Object.assign(() => true, { errors: null, schema: command.contract.input.validate.schema });
  const contract = { ...command.contract, input: { ...command.contract.input, validate } };
  const { reply } = await epCall(client.nc, client.space, { mode: "inst", instanceId, epoch }, {
    endpoint: "manager", command: "run-start", caller: client.caller, contract, bind: { instanceId, epoch },
    args: { source: program(allowed), ceiling: {
      publish: { allow: { mode: "all" }, deny: [] }, subscribe: { allow: { mode: "all" }, deny: [] },
    } },
  }, { deadlineMs: 10_000 });
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, "bad-request");
  assert.ok(reply.error?.message.includes('"ceiling"'));
}

/** One request for a channel read, the way it takes from the Manager to the sign-in service and back. */
interface TappedRead { readonly request: RemoteRunReadRequest; answer?: RemoteRunReadResult; error?: unknown }

/** What a cell can change on that way. */
class Tap {
  readonly reads: TappedRead[] = [];
  listed = true;
  /** Runs before a request leaves the Manager. It may throw, as a broken connection does. */
  before: ((request: RemoteRunReadRequest) => unknown) | undefined;
  /** Runs when the answer is there and before the Manager gets it. */
  after: ((read: TappedRead) => unknown) | undefined;
  token: string | undefined;
  kind: string | undefined;
  clear(): void { this.before = this.after = this.token = this.kind = undefined; this.listed = true; }
  of(runId: string): TappedRead[] { return this.reads.filter(({ request }) => request.read.runId === runId); }
  stands: Stands = async (runId, channel) => this.of(runId).some(({ request: { read } }) => read.channel === channel && read.after !== undefined);
}
const unreachable = (): never => { throw new Error("connect ECONNREFUSED"); };

/** Hands a request on and its answer back as a proxy in front of the sign-in service does. */
async function startProxy(service: () => AuthServiceHandle | undefined): Promise<{ url: string; server: Server }> {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const target = service();
      if (target === undefined) throw new Error("no sign-in service");
      const response = await fetch(`${target.url}${req.url}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(PROXY_MS),
        headers: { "content-type": "application/json", authorization: `Bearer ${target.cap}` }, body: Buffer.concat(chunks) });
      const body = await response.text();
      res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" }).end(body);
    } catch { res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "the sign-in service did not answer" })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function hostedManager(
  fx: Awaited<ReturnType<typeof startHostedAuthFixture>>, owner: string, live: () => AuthServiceHandle,
  idpToken: string, state: remote.RemoteManagerIdentityState, tap: Tap, proxyUrl: string,
): Promise<{ manager: Manager; credentials: Record<string, string> }> {
  const account = fx.accounts[0]!;
  const authority = (request: RemoteManagerAuthorityRequest) => authPost<RemoteManagerAuthorityMaterial>(live(), "/manager-service-authority", { idpToken, request });
  const prepared = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "prepare"));
  const registered = await registerRemoteManagerAuthority({ space: account.space, server: fx.servers, owner, instanceId: state.instanceId,
    serveActor: prepared.actors.serve, prepareCreds: remote.materialCredential(prepared, "executor", state.identities.executor), tlsRequired: false, evict: async holders => holders.map(() => true) });
  const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
  const activated = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
  }));
  const proof = remote.currentRegistrationProof(activated);
  const supervisorCreds = remote.materialCredential(prepared, "supervisor", state.identities.supervisor);
  const standing = remote.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call: authority });
  const root = join(fx.dir, "manager-root");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  const unused = async (): Promise<never> => { throw new Error("this fixture opens no agent or terminal session"); };
  const credentials = {
    supervisor: supervisorCreds, executor: remote.materialCredential(prepared, "executor", state.identities.executor), serve: remote.materialCredential(activated, "serve", state.identities.serve),
    goalWriter: remote.materialCredential(activated, "goalWriter", state.identities.goalWriter), sessionLedger: remote.materialCredential(activated, "sessionLedger", state.identities.sessionLedger),
  };
  const requestRunRead = async (request: RemoteRunReadRequest): Promise<RemoteRunReadResult> => {
    const read: TappedRead = { request };
    tap.reads.push(read);
    try {
      await tap.before?.(request);
      read.answer = await postManagerAuthority(`${proxyUrl}/manager-service-authority`, "", undefined, tap.kind === undefined ? request : { ...request, kind: tap.kind },
        "manager run read", tap.token ?? idpToken) as RemoteRunReadResult;
      await tap.after?.(read);
      return read.answer;
    } catch (error) {
      read.error = error;
      throw runReadRefusal(error) ?? error;
    }
  };
  const manager = new Manager({ space: account.space, servers: fx.servers, workspaceRoot: root, runtime: runtime.name, remoteAuthority: {
    ...standing, owner, actors: prepared.actors, instanceId: state.instanceId, lifecycleUid: state.lifecycleUid, identities: state.identities, supervisorCreds,
    executorCreds: remote.materialCredential(prepared, "executor", state.identities.executor),
    renewExecutor: async () => remote.materialCredential(await authority(remote.remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: proof })), "executor", state.identities.executor),
    serveCreds: remote.materialCredential(activated, "serve", state.identities.serve),
    goalWriterCreds: remote.materialCredential(activated, "goalWriter", state.identities.goalWriter),
    sessionLedgerCreds: remote.materialCredential(activated, "sessionLedger", state.identities.sessionLedger), serveGrant: registered.serveGrant,
    mintSessionServing: unused, mintRetirementRequester: unused, prepareAgentRetirement: unused, validateRetainedAgent: unused, enrollManagedAgent: unused,
    agentBearerExchangeUrl: live().publicUrl!,
    scanGoalIndex: async () => {
      const request = remote.remoteManagerGoalIndexScanRequest(state, "cli", proof, registered.processEpoch);
      return remote.remoteManagerGoalIndexEntries(await authPost(live(), "/manager-service-authority", { idpToken, request }), request, owner);
    },
    authorizeAdmin: async (caller) => {
      const request = remote.remoteManagerAdminAuthorizationRequest(state, "cli", proof, registered.processEpoch, caller);
      return remote.remoteManagerAdminAuthorized(await authPost(live(), "/manager-service-authority", { idpToken, request }), request, owner);
    },
    runHosting: remote.remoteRunHosting({ state, owner, registrationProof: proof, accountPublicKey: account.accountPublicKey, processEpoch: registered.processEpoch,
      requestRunAdmission: request => authPost<RemoteRunAdmissionResult>(live(), "/manager-service-authority", { idpToken, request }),
      requestRunSubmission: request => authPost<RemoteRunSubmissionResult>(live(), "/manager-service-authority", { idpToken, request }),
      requestRunAttempt: request => authPost<RemoteRunAttemptResult>(live(), "/manager-service-authority", { idpToken, request }),
      requestRunRead, runReadsListed: () => tap.listed,
      call: authority,
    }),
  } });
  return { manager, credentials };
}

/** The shipped `cotal supervise` as a program of its own, on a computer where the runner signed in and joined the space. */
async function shippedManager(fx: Awaited<ReturnType<typeof startHostedAuthFixture>>, origin: string, service: AuthServiceHandle): Promise<{ instanceId: string; stop(): Promise<void> }> {
  const { space, sentinelCreds } = fx.accounts[0]!, root = join(fx.dir, "joined"), idpUrl = `${origin}/api/auth`;
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  persistRemoteUserEntry(space, fx.servers, root, { space, server: fx.servers, tlsRequired: false, sentinelCreds, policy: { events: "required" },
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: origin, audience: origin }, endpoints: { url: service.publicUrl! } } }, false, false);
  saveIdpSession(homeCotalDir(), idpUrl, { token: "fixture-session", expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "runner" });
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), resolve(import.meta.dirname, "../../../bin/cotal.ts"),
    "supervise", "--space", space, "--server", fx.servers, "--runtime", "pty"],
  { cwd: root, env: { ...smokeTelemetryEnv(), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const release = teardownOnSignal(child);
  const stop = async (): Promise<void> => { await killAndAwaitExit(child); release(); };
  let said = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (chunk: Buffer) => { said += chunk; printed.push(...String(chunk).split("\n")); });
  for (const until = performance.now() + 60_000; !said.includes("manager up"); await delay(100)) {
    if (child.exitCode === null && performance.now() < until) continue;
    await stop();
    throw new Error(`cotal supervise did not come up (exit ${child.exitCode}): ${said.slice(-800)}`);
  }
  return { instanceId: remote.loadOrCreateRemoteManagerIdentity(root, space).instanceId, stop };
}

function authRequest(service: AuthServiceHandle, path: string, body: unknown): Promise<Response> {
  return fetch(`${service.url}${path}`, { method: "POST", headers: {
    "content-type": "application/json", authorization: `Bearer ${service.cap}`,
  }, body: JSON.stringify(body) });
}

async function authPost<T>(service: AuthServiceHandle, path: string, body: unknown): Promise<T> {
  const response = await authRequest(service, path, body);
  assert.ok(response.ok, `${path} refused (HTTP ${response.status})`);
  return await response.json() as T;
}

async function observerFor(servers: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, space: string) {
  return openAuthorityClient({ server: servers, space, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: "run-ceiling-observer", log: () => {},
    grants: id => ({ publish: [`$JS.API.CONSUMER.LIST.${chatStream(space)}`, `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.UPDATE.${chatStream(space)}`], subscribe: [`_INBOX_${id}.>`] }) });
}

async function userAuthCells(): Promise<void> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "run-ceiling-idp", alg: "EdDSA" };
  const idp = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/auth/token" ? { token: await signIn("runner") } : { keys: [jwk] }));
  });
  await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const signIn = async (subject: string): Promise<string> => {
    const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject(subject)
      .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    secrets.add(token);
    return token;
  };
  let fx: Awaited<ReturnType<typeof startHostedAuthFixture>> | undefined;
  let service: AuthServiceHandle | undefined, manager: Manager | undefined;
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined, timers: Awaited<ReturnType<typeof hostTimerWriter>> | undefined;
  const connections: NatsConnection[] = [];
  const tap = new Tap();
  try {
    fx = await startHostedAuthFixture("run-ceiling", 1, { idpUrl: `${origin}/api/auth`, maxPayload: BROKER_LIMIT });
    const { servers } = fx;
    const account = fx.accounts[0]!;
    const { space, auth, stateDir, store, accountPublicKey } = account;
    const secret = (await loadOwnerSecret(store, space))!;
    secrets.add(Buffer.from(secret).toString("hex"));
    secrets.add(Buffer.from(secret).toString("base64"));
    secrets.add(account.sentinelCreds);
    const owner = deriveOwnerForIdpSubject(secret, origin, "runner");
    const posterOwner = deriveOwnerForIdpSubject(secret, origin, "poster");
    // The participant manager's registering actor can read both channels; the actual starter cannot.
    grantActor(stateDir, { owner, actor: "cli", scope: ["admin", "spawn", "run", "supervise"], allowSubscribe: [">"], allowPublish: [">"] });
    const runner = grantActor(stateDir, { owner, actor: "runner", scope: ["run"], allowSubscribe: [allowed], allowPublish: [] });
    grantActor(stateDir, { owner: posterOwner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [allowed, forbidden, "team.>"] });
    const idpToken = await signIn("runner"), posterToken = await signIn("poster");
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const startService = async (): Promise<void> => {
      service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
        servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false } });
      secrets.add(service.cap);
    };
    const live = (): AuthServiceHandle => { if (service === undefined) throw new Error("the sign-in service is away"); return service; };
    await startService();
    proxy = await startProxy(() => service);
    const state = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "manager-identity"), space);
    const startManager = async () => {
      const hosted = await hostedManager(fx!, owner, live, idpToken, state, tap, proxy!.url);
      manager = hosted.manager;
      for (const creds of Object.values(hosted.credentials)) secrets.add(creds);
      await manager.start();
      return hosted.credentials;
    };
    const managerCreds = await startManager();
    const timerNc = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: 0 });
    connections.push(timerNc);
    timers = await hostTimerWriter(timerNc, space, { pollMs: 1_000 });
    const callerView = { view: "manager-caller", managerInstanceId: state.instanceId };
    const dial = async (body: Record<string, unknown>) => {
      const { token } = await authPost<{ token: string }>(live(), "/exchange", body);
      secrets.add(token);
      const nonce = mintLifecycleUid();
      const nc = await connect({ servers, authenticator: [credsAuthenticator(new TextEncoder().encode(account.sentinelCreds)), tokenAuthenticator(token)],
        name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000 });
      connections.push(nc);
      return { nc, nonce };
    };
    const dialMember = async (row: typeof runner, managerInstanceId = state.instanceId) => {
      const { nc, nonce } = await dial({ idpToken, actor: row.actor, ...callerView, managerInstanceId });
      const caller = await issuedUserCaller(nc, space, nonce, { owner, actor: row.actor, uid: row.lifecycleUid! });
      return managerClient(nc, space, caller, managerInstanceId);
    };
    const client = await dialMember(runner);
    const { nc: poster } = await dial({ idpToken: posterToken, actor: "cli" });
    const observer = await observerFor(servers, auth, space);
    try {
      const post = (channel: string, words?: string, bytes?: number) => postMessage(poster, space, posterOwner, "cli", channel, words, bytes);
      const run = (channel: string, from = client, keyed = false) =>
        driveWait(from, tap.stands, channel, () => post(channel), keyed);
      await cell("user-auth: a ledger-authorized channel wait completes on another member's post", async () => {
        assertWaitCompleted(await run(allowed), allowed);
      });
      await cell("user-auth: a three-character actor can start the same allowed wait", async () => {
        const row = grantActor(stateDir, { owner, actor: "dev", scope: ["run"], allowSubscribe: [allowed], allowPublish: [] });
        assertWaitCompleted(await run(allowed, await dialMember(row)), allowed);
      });
      await cell("user-auth: the manager's read reach does not admit a channel denied to the starter", async () => {
        assertWaitDenied(await run(forbidden), forbidden);
      });
      await cell("user-auth: manager-caller exchange refuses an authenticated principal with no ledger row", async () => {
        const response = await authRequest(live(), "/exchange", { idpToken: await signIn("ungranted"), actor: "cli", ...callerView });
        assert.equal(response.status, 401);
        const body = await response.json() as { error?: string; token?: string };
        assert.ok(body.token === undefined, "the exchange must not return a bearer");
        assert.ok(body.error?.includes('actor "cli" is not granted for this user'));
      });
      await cell("user-auth: the run-start endpoint refuses a caller-supplied ceiling", () => assertSuppliedCeilingRefused(client));
      await cell("user-auth manager.run-start-keyed: the starter's allowed channel wakes the run", async () => {
        assertWaitCompleted(await run(allowed, client, true), allowed);
      });
      await cell("user-auth manager.run-start-keyed: the starter's out-of-grant channel is refused", async () => {
        assertWaitDenied(await run(forbidden, client, true), forbidden);
      });
      const grant = (actor: string, allowSubscribe: string[], lifecycleUid?: string) =>
        grantActor(stateDir, { owner, actor, scope: ["run"], allowSubscribe, allowPublish: [">"],
          ...(lifecycleUid !== undefined ? { lifecycleUid } : {}) });
      await cell("user-auth: a same-lifecycle narrowing before admission removes the channel", async () => {
        const row = grant("narrowed", [allowed, forbidden]);
        const oldConnection = await dialMember(row);
        grant(row.actor, [allowed], row.lifecycleUid);
        assertWaitDenied(await run(forbidden, oldConnection), forbidden);
      });
      await cell("user-auth: a wildcard grant admits a concrete channel within its pattern", async () => {
        assertWaitCompleted(await run("team.build", await dialMember(grant("team_reader", ["team.>"]))), "team.build");
      });
      await cell("user-auth: a wildcard read grant does not admit a concrete channel outside the pattern", async () => {
        assertWaitDenied(await run(forbidden, await dialMember(grant("team_reader_outside", ["team.>"]))), forbidden);
      });
      await cell("user-auth: a generated room still cannot exercise channel publish authority", async () => {
        await assertGeneratedRoomDenied(await dialMember(grant("room_writer", [">"])), "publish to");
      });
      /** Who asks for a run's state. Some starters lose their own sign-in on the way. */
      let viewer = client;
      /** Start `source`, and once a wait on `channel` stands, run `then` once. */
      const once = async (from: Client, source: string, channel: string, then: (runId: string) => Promise<unknown>) => {
        let done = false;
        const runId = await startRun(from, source);
        const view = await observeRun(viewer, runId, async () => {
          if (done || !await tap.stands(runId, channel)) return;
          done = true;
          await then(runId);
        }, 60_000);
        assert.ok(done, `the run never waited on "${channel}": ${view.status?.failure?.message ?? view.status?.state}`);
        return view;
      };
      await cell("user-auth: a right the starter gains after the start is not usable by the run", async () => {
        const row = grant("gaining", [allowed]);
        const view = await once(await dialMember(row), twoWaits(allowed, forbidden), allowed, async () => {
          grant(row.actor, [allowed, forbidden], row.lifecycleUid);
          await post(allowed);
        });
        assertWaitDenied(view, forbidden);
      });
      const lost = async (view: RunStatusView) => {
        assert.equal(view.status?.state, "failed", `expected the run to fail, got ${view.status?.state ?? "no status"}`);
        assert.match(view.status?.failure?.message ?? "", new RegExp(`channel "${allowed}"`), "the run names the channel it lost");
        assert.ok(!JSON.stringify(view.journal).includes(text), "the journal carries nothing of the message");
        assert.ok(tap.of(view.runId).every(({ answer }) => !answer?.messages?.length), "no answer brought a message");
        assert.ok(tap.of(view.runId).some(({ answer }) => answer?.authorized === false), "the sign-in service said no");
      };
      await cell("user-auth: a right taken while the run waits: the message does not arrive and the run says why", async () => {
        const row = grant("narrowing", [allowed, "team.>"]);
        await lost(await once(await dialMember(row), program(allowed), allowed, async () => {
          grant(row.actor, ["team.>"], row.lifecycleUid);
          await post(allowed);
        }));
      });
      await cell("user-auth: a starter removed while the run waits: the message does not arrive and the run says why", async () => {
        const row = grant("departing", [allowed]);
        await lost(await once(await dialMember(row), program(allowed), allowed, async () => {
          assert.ok(revokeActor(stateDir, owner, row.actor));
          await post(allowed);
        }));
      });
      await cell("user-auth: a right taken between the message and the answer: the answer holds nothing of it", async () => {
        const row = grant("overlapping", [allowed]);
        // The host has the read open when the message and the end of the right come together.
        await lost(await once(await dialMember(row), program(allowed), allowed, async () => {
          revokeActor(stateDir, owner, row.actor);
          await post(allowed);
        }));
      });
      const completed = (view: RunStatusView): void => assert.equal(view.status?.state, "completed", `${view.status?.state}: ${view.status?.failure?.message ?? ""}`);
      const matches = (view: RunStatusView): number => tap.of(view.runId).flatMap(({ answer }) => answer?.messages ?? []).length;
      /** Two waits in turn, each for its own words. The second would fail on the first one's message. */
      const inTurn = `const one = await wait(message(channel("${allowed}"), { matches: "^(first|second)$" }), { name: "one" });
assert(one.parts[0].text === "first", "the first message comes first");
const two = await wait(message(channel("${allowed}"), { matches: "^(first|second)$" }), { name: "two" });
assert(two.parts[0].text === "second", "and only once");`;
      const second = async (runId: string): Promise<void> => {
        for (let i = 0; i < 400; i++) {
          if (tap.of(runId).filter(({ request }) => request.read.after === undefined).length === 2 && tap.of(runId).at(-1)?.request.read.after !== undefined) { await post(allowed, "second"); return; }
          await delay(50);
        }
        throw new Error("the second wait never got its place");
      };
      await cell("the sign-in service stops and starts again: the message posted meanwhile arrives once", async () => {
        const view = await once(client, inTurn, allowed, async (runId) => {
          const stopped = service!;
          service = undefined;
          await stopped.close();
          await post(allowed, "first");
          await delay(3_000);
          await startService();
          void second(runId).catch(() => undefined);
        });
        completed(view);
      });
      const again = await dialMember(runner);
      await cell("an answer that is lost on the way comes again, and the message counts once", async () => {
        let lostAnswer = false;
        tap.after = (read) => { if (!lostAnswer && read.answer?.messages?.length) { lostAnswer = true; throw new Error("socket hang up"); } };
        const view = await once(again, inTurn, allowed, async (runId) => { await post(allowed, "first"); void second(runId).catch(() => undefined); });
        tap.clear();
        completed(view);
        assert.ok(lostAnswer && matches(view) >= 3, "the lost answer was asked for again");
      });
      await cell("the Manager stops and another process takes the run up: the message posted meanwhile arrives once", async () => {
        const runId = await startRun(again, inTurn);
        while (!await tap.stands(runId, allowed)) await delay(50);
        await manager!.stop();
        await post(allowed, "first");
        await startManager();
        const from = await dialMember(runner);
        void second(runId).catch(() => undefined);
        completed(await observeRun(from, runId, undefined, 60_000));
      });
      const member = viewer = await dialMember(runner);
      await cell("a sign-in service that does not list the request: a new wait is refused, and nothing is asked", async () => {
        tap.listed = false;
        const view = await observeRun(member, await startRun(member, program(allowed)));
        tap.clear();
        assert.equal(view.status?.state, "failed");
        assert.match(view.status.failure?.message ?? "", /does not read channels for workflow runs yet/);
        assert.equal(tap.of(view.runId).length, 0);
      });
      /** The wait stands, `away` begins, the message is posted, `back` ends it. The run may not end before that. */
      const holds = async (away: () => unknown, back: () => unknown): Promise<void> => {
        const view = await once(member, program(allowed), allowed, async (runId) => {
          await away();
          await post(allowed);
          // The read that is open now still answers for the time before.
          await delay(4_000);
          const reply = await member.call("run-status", { runId });
          const state = (reply.data as RunStatusView | undefined)?.status?.state;
          await back();
          if (state === "completed" && !tap.of(runId).some(({ error }) => error !== undefined)) return;
          assert.equal(state, "running", "the run waits while nobody answers");
        });
        completed(view);
      };
      /** No read is open when the cell begins to change something. */
      const between = async (change: () => unknown): Promise<void> => {
        let reached = (): void => {};
        const at = new Promise<void>(resolve => { reached = resolve; });
        tap.before = () => { tap.before = undefined; reached(); throw new Error("socket hang up"); };
        await at;
        await change();
      };
      await cell("an older sign-in service in the middle of a wait is no answer, and the wait goes on after it", () =>
        holds(() => between(() => { tap.kind = "manager-run-peek"; }), () => tap.clear()));
      await cell("an expired sign-in of the Manager is no answer, and the wait goes on after its renewal", () =>
        holds(() => between(() => { tap.token = "expired"; }), () => tap.clear()));
      await cell("a grant that cannot be read is no answer, and the wait goes on once it can", async () => {
        const file = join(actorLedgerDir(stateDir), `${owner}.${runner.actor}.json`), kept = readFileSync(file);
        await holds(() => between(() => writeFileSync(file, "{")), () => writeFileSync(file, kept));
      });
      await cell("a proxy that answers for a stopped service is no answer", () =>
        holds(() => between(() => { tap.before = unreachable; }), () => tap.clear()));
      await cell("a wait with a time limit ends on time without the sign-in service", async () => {
        tap.before = unreachable;
        const began = performance.now();
        const view = await observeRun(member, await startRun(member, `const none = await wait(message(channel("${allowed}")), { name: "heard", timeout: "3s" });
assert(none === null, "the time ran out");`));
        tap.clear();
        completed(view);
        assert.ok(performance.now() - began < 15_000);
      });
      await cell("a channel nobody could read is not called idle", async () => {
        let backAt = 0;
        tap.before = unreachable;
        const runId = await startRun(member, `const quiet = await wait(idle(channel("${allowed}"), "2s"), { name: "quiet" });
assert(quiet.channel === "${allowed}", "names the channel");`);
        void delay(7_000).then(() => { backAt = performance.now(); tap.clear(); });
        const view = await observeRun(member, runId, undefined, 60_000);
        completed(view);
        assert.ok(backAt > 0 && performance.now() - backAt > 2_000, "the window begins with the wait's place");
      });
      const early = `const heard = await wait(message(channel("${allowed}"), { matches: "^(early|late)$" }), { name: "heard" });
assert(heard.parts[0].text === "late", "a message from before the wait had its place is not seen");`;
      await cell("a message posted before the wait has its place is not seen, and the next one is", async () => {
        tap.before = async () => { tap.before = undefined; await post(allowed, "early"); };
        completed(await once(member, early, allowed, () => post(allowed, "late")));
      });
      const jsm = await jetstreamManager(observer.nc, { checkAPI: false });
      const limits = async (config: Record<string, unknown>) => { await jsm.streams.update(chatStream(space), { ...(await jsm.streams.info(chatStream(space))).config, ...config }); };
      await cell("messages the history limit removed before the run read them end the wait with that reason", async () => {
        const view = await once(member, program(allowed), allowed, async () => {
          await limits({ max_msgs_per_subject: 3 });
          await between(async () => { for (let i = 0; i < 6; i++) await post(allowed, `other ${i}`); });
        });
        await limits({ max_msgs_per_subject: 1000 });
        assert.equal(view.status?.state, "failed");
        assert.match(view.status.failure?.message ?? "", /may have been removed from the space's history before the run read them/);
      });
      await cell("a message close to the broker's limit reaches the run through the proxy", async () => {
        completed(await once(member, `const heard = await wait(message(channel("${allowed}"), { matches: "^large" }), { name: "heard" });
assert(heard.parts[0].text.length > 2000000, "the whole message");`, allowed, () => post(allowed, "large", BROKER_LIMIT - 8_192)));
      });
      // The journal's own bound, on every mesh: the result has to fit into one message of the broker, with its record.
      await cell("a message at the broker's limit stops the run with its reason: the run's journal cannot hold it", async () => {
        const view = await once(member, `await wait(message(channel("${allowed}"), { matches: "^large" }), { name: "heard" });`, allowed, () => post(allowed, "large", BROKER_LIMIT));
        assert.equal(view.status?.state, "released");
        assert.ok(printed.some(line => line.includes(view.runId) && line.includes("L5006")), "the Manager says why");
        const brought = tap.of(view.runId).filter(({ answer }) => answer?.messages?.length);
        assert.equal(Buffer.from(brought[0]!.answer!.messages![0]!.data, "base64").length, BROKER_LIMIT, "the whole message came through the proxy");
        await delay(3_000);
        assert.ok(tap.of(view.runId).filter(({ answer }) => answer?.messages?.length).length <= 2, "it is not asked for again and again");
      });
      await cell("a quiet wait asks a few times a minute and leaves no reader behind", async () => {
        const readers = async () => (await jsm.consumers.list(chatStream(space)).next()).filter(({ name }) => /^wf[rw]_/.test(name)).length;
        let most = 0;
        const view = await once(member, program(allowed), allowed, async (runId) => {
          const from = tap.of(runId).length;
          for (let i = 0; i < 25; i++) { await delay(1_000); most = Math.max(most, await readers()); }
          const asked = tap.of(runId).length - from;
          assert.ok(asked >= 1 && asked <= 4, `${asked} reads in 25 s`);
          await post(allowed);
        });
        completed(view);
        assert.ok(most <= 1, `${most} readers at once`);
        assert.equal(await readers(), 0);
      });
      await cell("the shipped `cotal supervise`: its run reads the starter's channel, and is refused another one", async () => {
        const shipped = await shippedManager(fx!, origin, live());
        try {
          const from = await dialMember(runner, shipped.instanceId);
          // Nothing here sees this program's reads, so the message is posted until the wait has its place.
          assertWaitCompleted(await observeRun(from, await startRun(from, program(allowed)), async () => { await post(allowed); await delay(500); }), allowed);
          assertWaitDenied(await observeRun(from, await startRun(from, program(forbidden))), forbidden);
        } finally { await shipped.stop(); }
      });
      await cell("the Manager's own credentials read nothing of the channel, beside a member who may", async () => {
        grantActor(stateDir, { owner, actor: "listener", scope: [], allowSubscribe: [allowed], allowPublish: [] });
        const { nc: listener } = await dial({ idpToken, actor: "listener" });
        const subject = chatSubject(space, "*", "*", allowed), stream = chatStream(space);
        const heard = new Map<string, number>();
        const listen = async (name: string, nc: NatsConnection): Promise<void> => {
          heard.set(name, 0);
          nc.subscribe(subject, { callback: (error) => { if (!error) heard.set(name, heard.get(name)! + 1); } });
          await nc.flush();
        };
        await listen("a member", listener);
        const reached: string[] = [];
        const seq = await post(allowed);
        for (const [name, creds] of Object.entries(managerCreds)) {
          const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
          connections.push(nc);
          await listen(name, nc);
          for (const [what, api, body] of [
            ["a consumer", `CONSUMER.CREATE.${stream}.probe.${subject}`, { stream_name: stream, config: { durable_name: "probe", filter_subject: subject, ack_policy: "none" } }],
            ["a stream read", `STREAM.MSG.GET.${stream}`, { seq }], ["a direct read", `DIRECT.GET.${stream}`, { seq }],
          ] as const)
            if (await nc.request(`$JS.API.${api}`, JSON.stringify(body), { timeout: 1_500 }).then(({ data }) => !new TextDecoder().decode(data).includes('"error"'), () => false)) reached.push(`${name}: ${what}`);
        }
        await post(allowed);
        await delay(500);
        assert.deepEqual(reached, []);
        assert.equal(heard.get("a member"), 2, "a member who may read the channel hears it");
        for (const name of Object.keys(managerCreds)) assert.equal(heard.get(name), 0, `${name} hears the channel`);
      });
      await cell("nothing of a message and no credential stands in what the Manager and the service print", async () => {
        const banned = [Buffer.from(text).toString("base64").slice(0, 12), ...secrets];
        const found = printed.filter(line => banned.some(secret => line.includes(secret)) || line.includes(`"${text}"`));
        assert.equal(found.length, 0, `${found.length} lines`);
      });
    } finally { await observer.close(); }
  } finally {
    try {
      await manager?.stop();
    } finally {
      await timers?.stop();
      proxy?.server.close();
      for (const nc of connections) await nc.close();
      try { await service?.close(); }
      finally {
        try { await fx?.close(); }
        finally { await new Promise<void>(resolve => idp.close(() => resolve())); }
      }
    }
  }
}

async function staticCell(): Promise<void> {
  const space = `static-ceiling-${Date.now().toString(36)}`, root = join(home, "static-root");
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  const { servers } = broker;
  let manager: Manager | undefined;
  const connections: NatsConnection[] = [];
  const open = async (creds: string) => {
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    connections.push(nc);
    return nc;
  };
  try {
    saveSpaceAuth(authDir(root), auth);
    recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() });
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    manager = new Manager({ space, servers, workspaceRoot: root, runtime: runtime.name });
    await manager.start();
    const identity = newIdentity(), uid = mintLifecycleUid();
    const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const creds = await withIssuerSession({ servers, space, auth, tls: false }, session =>
      mintCreds(auth, identity, "agent", { lifecycleUid: uid, capabilities: ["run"], expiresInSeconds: 300, issued,
        allowSubscribe: [allowed], allowPublish: [">"], issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] } }));
    const client = await managerClient(await open(creds), space, { owner: DEV_OWNER, actor: identity.id, uid, generation: issued.generation });
    const poster = newIdentity();
    const posterNc = await open(await mintCreds(auth, poster, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: [], allowPublish: [allowed] }));
    const observer = await observerFor(servers, auth, space);
    try {
      const jsm = await jetstreamManager(observer.nc, { checkAPI: false });
      // On a static mesh the wait has a consumer of its own.
      const stands: Stands = async (_runId, channel) => (await jsm.consumers.list(chatStream(space)).next())
        .some(c => c.name.startsWith("wfw_") && c.config.filter_subject === chatSubject(space, "*", "*", channel));
      const post = (words?: string) => postMessage(posterNc, space, DEV_OWNER, poster.id, allowed, words);
      assertWaitCompleted(await driveWait(client, stands, allowed, () => post()), allowed);
      await cell("static: a message posted before the wait has its place is not seen, and the next one is", async () => {
        await post("early");
        const runId = await startRun(client, `const heard = await wait(message(channel("${allowed}"), { matches: "^(early|late)$" }), { name: "heard" });
assert(heard.parts[0].text === "late", "a message from before the wait had its place is not seen");`);
        let posted = false;
        const view = await observeRun(client, runId, async () => { if (!posted && await stands(runId, allowed)) { posted = true; await post("late"); } });
        assert.equal(view.status?.state, "completed", view.status?.failure?.message);
      });
      await cell("static: a generated room gains no read grant from a concrete channel grant", () => assertGeneratedRoomDenied(client, "read"));
    } finally { await observer.close(); }
  } finally {
    try { await manager?.stop(); }
    finally {
      for (const nc of connections) await nc.close();
      await broker.stop();
    }
  }
}

try {
  try { await userAuthCells(); }
  catch (error) {
    failed++;
    console.error(`  ✗ user-auth fixture (${safeError(error)})`);
  }
  await cell("static: an issued agent's channel wait completes on another agent's post", staticCell);
} finally {
  rmSync(home, { recursive: true, force: true });
}
emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
