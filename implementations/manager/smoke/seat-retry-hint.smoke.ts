import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { CotalEndpoint, bearerCommandFailure, controlCall, credsFromJwt, discardLaunchArtifacts, mintLifecycleUid, newIdentity } from "@cotal-ai/core";
import { configFromEnv, controlEndpoint, MeshAgent, startControlServer } from "@cotal-ai/connector-core";
import { AuthorizationError } from "@nats-io/transport-node";
import { EndpointReconnect } from "../../../packages/core/dist/endpoint-reconnect.js";
import type { ActiveTurn, SettledTurn } from "../../../extensions/connector-core/dist/agent-turns.js";
import { hintLocalSeats } from "../src/seat-retry-hint.js";
import type { ManagedAgent } from "../src/seat-types.js";

function sleepingEndpoint() {
  const ep = new CotalEndpoint({ space: "hint-proof", card: { name: "hint-proof", kind: "agent" } });
  const internals = ep as unknown as {
    lifecycle: { reestablishing: boolean; stopped: boolean };
    cred: { bearerRenewalFailures: number; bearerRenewalRefusal?: string; currentBearer: string; bearerAdoptedAtMs: number; currentCreds?: string };
    identity: { userMode: boolean; bearerSource?: () => Promise<string>; credsSource?: () => Promise<string>; readOnce?: boolean };
    reconnection: EndpointReconnect;
    conn: { nc?: unknown };
    connection: { bindConnection(): Promise<void>; connectAndBind(): Promise<void>; watchStatus(): void };
    credentials: { refreshBearer(): Promise<void> };
  };
  const now = Math.floor(Date.now() / 1000);
  internals.identity.userMode = true;
  internals.cred.currentBearer = `test.${Buffer.from(JSON.stringify({ iat: now, exp: now + 300 })).toString("base64url")}.test`;
  internals.cred.bearerAdoptedAtMs = Date.now();
  internals.lifecycle.reestablishing = true;
  const sleeping = internals.reconnection.backoff(5000);
  return { ep, ...internals, sleeping };
}

const staticIdentity = newIdentity();
const staticCred = (claims: { iat?: number; exp?: number }) => credsFromJwt(
  `test.${Buffer.from(JSON.stringify({ sub: staticIdentity.id, ...claims })).toString("base64url")}.test`, staticIdentity);
const seconds = Math.floor(Date.now() / 1000);
for (const [label, sourced, creds, accepted] of [
  ["healthy source-backed credential", true, staticCred({ iat: seconds - 10, exp: seconds + 300 }), true],
  ["source with no cached credential", true, undefined, false],
  ["source with overdue credential", true, staticCred({ iat: seconds - 100, exp: seconds + 10 }), false],
  ["unbounded static credential", false, staticCred({}), true],
  ["malformed static credential", false, "missing JWT", false],
] as const) {
  const { ep, identity, cred, reconnection, sleeping } = sleepingEndpoint();
  identity.userMode = false;
  let fetched = 0;
  if (sourced) identity.credsSource = async () => { fetched++; return creds ?? ""; };
  cred.currentCreds = creds;
  try {
    assert.equal(ep.retryAfterManagerRecovery(), accepted, label);
    assert.equal(fetched, 0, "the hint does not fetch credentials");
  } finally { reconnection.kickBackoff(); await sleeping; }
}

// Drive the renewal timer from launch options, then use the real authenticated control round trip.
{
  const unreachable = createServer(socket => socket.destroy());
  unreachable.listen(0, "127.0.0.1");
  await once(unreachable, "listening");
  const addr = unreachable.address();
  assert.ok(addr && typeof addr !== "string");
  const base = configFromEnv({ COTAL_NAME: "hint-proof", COTAL_SPACE: "hint-proof" });
  const owner = `u_${"a".repeat(26)}`, actor = "hint_proof";
  let attempts = 0;
  const agent = new MeshAgent({ ...base, kind: "agent", servers: `nats://127.0.0.1:${addr.port}`,
    lifecycleUid: mintLifecycleUid(), managerInstanceId: mintLifecycleUid(),
    userAuth: { owner, actor, sentinelCreds: staticCred({}), bearer: async () => {
      if (++attempts === 1) {
        const now = Math.floor(Date.now() / 1000);
        return `test.${Buffer.from(JSON.stringify({ sub: owner, act: { actor }, iat: now - 120, exp: now + 20 })).toString("base64url")}.test`;
      }
      throw bearerCommandFailure(Object.assign(new Error(), { code: 2 }), "fixture exchange Retry-After", 30_000, "retry-after 60\n");
    } },
  });
  const artifacts: string[] = [];
  const endpoint = controlEndpoint(base.space, base.name, artifacts);
  const server = startControlServer(agent, endpoint, async () => ({}));
  let renewalRejected = false;
  agent.ep.on("warning", (error: Error) => { if (error.message.includes("fixture exchange Retry-After")) renewalRejected = true; });
  const started = agent.start(250);
  try {
    await once(server, "listening");
    for (const end = Date.now() + 12_000; !renewalRejected && Date.now() < end;) await delay(25);
    assert.ok(renewalRejected, "the live agent reached the named renewal wait");
    assert.equal(attempts, 2);
    const call = (op: string) => controlCall(endpoint, { op }, { timeoutMs: 1000, maxReplyBytes: 4096 }).then(JSON.parse);
    assert.equal((await call("version")).retryAfterManagerRecovery, true);
    assert.deepEqual(await call("retry-after-manager-recovery"), { ok: false });
    await delay(100);
    assert.equal(attempts, 2, "the authenticated hint did not interrupt Retry-After");
    console.log("ok authenticated retry hint does not interrupt a named renewal wait");
  } finally {
    await agent.stop();
    await started;
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => unreachable.close(() => resolve()))]);
    discardLaunchArtifacts(artifacts);
  }
}

for (const code of ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "authorization"]) {
  const { ep, connection, reconnection, sleeping } = sleepingEndpoint();
  connection.bindConnection = async () => { throw code === "authorization" ? new AuthorizationError("authorization violation") : Object.assign(new Error(), { code }); };
  await assert.rejects(connection.connectAndBind());
  assert.equal(ep.retryAfterManagerRecovery(), code !== "authorization", code);
  reconnection.kickBackoff();
  await sleeping;
}

for (const stdout of ["exchange-unanswered", "retry-after 60", ""]) {
  const { ep, identity, credentials, reconnection, lifecycle, sleeping } = sleepingEndpoint();
  const error = bearerCommandFailure(Object.assign(new Error(), { code: 1 }), "exchange failed", 30_000, stdout);
  let attempts = 0;
  identity.bearerSource = async () => { attempts++; throw error; };
  await credentials.refreshBearer();
  assert.equal(ep.retryAfterManagerRecovery(), stdout === "exchange-unanswered");
  assert.equal(ep.retryAfterManagerRecovery(), false);
  await delay(10); // a renewal starts once the one before it has ended
  assert.equal(attempts, stdout === "exchange-unanswered" ? 2 : 1);
  lifecycle.stopped = true;
  reconnection.kickBackoff();
  await sleeping;
  await ep.stop();
}

{
  const { ep, reconnection, sleeping } = sleepingEndpoint();
  const activeTurns = new Map([["current", { surfaced: true, payload: "keep working" }]]);
  const agent = { config: { managerInstanceId: "manager" }, ep, activeTurns, settledTurns: new Map(), quiesced: false, _stopping: false };
  const before = structuredClone(activeTurns);
  assert.equal(MeshAgent.prototype.retryAfterManagerRecovery.call(agent as unknown as MeshAgent), true);
  await sleeping;
  assert.deepEqual(activeTurns, before, "the hint must not change the active turn");
  reconnection.resetRetryDelay();
  const next = reconnection.backoff(5000);
  try {
    const yielded = new MeshAgent({ ...configFromEnv({ COTAL_NAME: "hint-proof", COTAL_SPACE: "hint-proof" }), managerInstanceId: "manager" });
    const state = yielded as unknown as {
      activeTurns: Map<string, ActiveTurn>; settledTurns: Map<string, SettledTurn>;
      requireConnected(): Promise<void>; managerInvoke(): Promise<{ ok: true; data: { state: string } }>;
    };
    state.requireConnected = async () => {};
    state.managerInvoke = async () => ({ ok: true, data: { state: "succeeded" } });
    state.activeTurns.set("ordinary", { goalId: "ordinary", payload: "task", acceptedAt: 1, surfaced: true, deadlineAt: Date.now() + 60_000 });
    assert.equal((await yielded.yieldTurn("done", { turn: "ordinary" })).ok, true);
    const agentWithSettlements = { ...agent, settledTurns: state.settledTurns } as unknown as MeshAgent;
    assert.equal(MeshAgent.prototype.retryAfterManagerRecovery.call(agentWithSettlements), true, "an ordinary yielded turn does not end the seat");
    await next;
    reconnection.resetRetryDelay();
    const afterOnce = reconnection.backoff(5000);
    state.activeTurns.set("once", { goalId: "once", payload: "task", acceptedAt: 1, surfaced: true, once: {} });
    assert.equal((await yielded.yieldTurn("done", { turn: "once" })).ok, true);
    assert.equal(MeshAgent.prototype.retryAfterManagerRecovery.call(agentWithSettlements), false, "a once seat that actually yielded ignores the hint");
    reconnection.kickBackoff();
    await afterOnce;
  } finally { reconnection.kickBackoff(); }
}

for (const path of ["start", "manual reconnect", "native reconnect"] as const) {
  const { ep, connection, conn, identity, reconnection, sleeping } = sleepingEndpoint();
  connection.bindConnection = async () => {};
  assert.equal(reconnection.claimRetryHint(), true);
  reconnection.blockRetryHint();
  reconnection.kickBackoff();
  await sleeping;
  const next = reconnection.backoff(5000);
  try {
    assert.equal(ep.retryAfterManagerRecovery(), false, `${path}: earlier refusal blocks the hint`);
    if (path === "start") await ep.start();
    if (path === "manual reconnect") await ep.reconnect();
    if (path === "native reconnect") {
      identity.userMode = false;
      identity.readOnce = true;
      conn.nc = { request() {}, isClosed: () => false, getServer: () => "fixture", async *status() { yield { type: "reconnect", server: "reconnected" }; } };
      const connected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("native reconnect did not finish")), 2000);
        ep.on("transport", ({ connected, server }) => { if (connected && server === "reconnected") { clearTimeout(timer); resolve(); } });
      });
      connection.watchStatus();
      await connected;
      conn.nc = undefined;
    }
    reconnection.kickBackoff();
    await next;
    const later = reconnection.backoff(5000);
    assert.equal(ep.retryAfterManagerRecovery(), true, `${path}: the next outage accepts its own hint`);
    await later;
  } finally { reconnection.kickBackoff(); }
}

{
  const { ep, reconnection, sleeping } = sleepingEndpoint();
  reconnection.kickBackoff();
  await sleeping;
  await reconnection.backoff(1);
  assert.equal(ep.retryAfterManagerRecovery(), false, "an elapsed timer is no longer a wait");
  const next = reconnection.backoff(5000);
  assert.equal(ep.retryAfterManagerRecovery(), true, "the stale hint did not consume the next wait's allowance");
  await next;
}

{
  const { ep, reconnection, cred, sleeping } = sleepingEndpoint();
  cred.bearerRenewalFailures = 1;
  assert.equal(ep.retryAfterManagerRecovery(), false, "cannot wake a failed renewal, including one waiting on Retry-After");
  cred.bearerRenewalFailures = 0;
  reconnection.blockRetryHint();
  assert.equal(ep.retryAfterManagerRecovery(), false, "cannot wake after broker refusal");
  reconnection.kickBackoff();
  await sleeping;
}

{
  const { ep, reconnection, sleeping } = sleepingEndpoint();
  for (let i = 0; i < 8; i++) reconnection.nextRetryDelayMs();
  assert.equal(Array.from({ length: 10 }, () => ep.retryAfterManagerRecovery()).filter(Boolean).length, 1);
  await sleeping;
  const next = reconnection.backoff(5000);
  assert.equal(ep.retryAfterManagerRecovery(), false, "failed early try cannot admit another hint in the same failure streak");
  assert.ok(reconnection.nextRetryDelayMs() >= 30_000, "early retry must keep the backoff level");
  reconnection.kickBackoff();
  await next;
}

{
  const { ep, reconnection, lifecycle, sleeping } = sleepingEndpoint();
  lifecycle.stopped = true;
  assert.equal(ep.retryAfterManagerRecovery(), false);
  reconnection.kickBackoff();
  await sleeping;
}

const managed = (path: string) => ({ control: { path }, handle: { status: () => "running" } }) as ManagedAgent;
const seats = new Map([["old", managed("old")], ["adopted", managed("adopted")],
  ["hand-connected", { handle: { status: () => "running" } } as ManagedAgent]]);
const calls: Array<[string, string]> = [];
const call: typeof controlCall = async (control, frame) => {
  const { op } = frame as { op: string };
  calls.push([control.path, op]);
  return JSON.stringify({ ok: true, ...(control.path === "adopted" ? { retryAfterManagerRecovery: true } : {}) });
};
await Promise.all([hintLocalSeats(seats, () => true, call), new Promise<void>(resolve => setTimeout(resolve, 600))]);
assert.deepEqual(calls, [["old", "version"], ["adopted", "version"], ["adopted", "retry-after-manager-recovery"]]);
console.log("ok retry hint: dial failures, refusals, renewal waits, flooding, active turn, ended run, adopted, stopped, older and hand-connected agents");
