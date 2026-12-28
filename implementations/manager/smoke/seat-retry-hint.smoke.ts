import assert from "node:assert/strict";
import { CotalEndpoint, bearerCommandFailure, type controlCall } from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { AuthorizationError } from "@nats-io/transport-node";
import { EndpointReconnect } from "../../../packages/core/dist/endpoint-reconnect.js";
import { hintLocalSeats } from "../src/seat-retry-hint.js";
import type { ManagedAgent } from "../src/seat-types.js";

function sleepingEndpoint() {
  const ep = new CotalEndpoint({ space: "hint-proof", card: { name: "hint-proof", kind: "agent" } });
  const internals = ep as unknown as {
    lifecycle: { reestablishing: boolean; stopped: boolean };
    cred: { bearerRenewalFailures: number; bearerRenewalRefusal?: string; currentBearer: string; bearerAdoptedAtMs: number };
    identity: { userMode: boolean; bearerSource?: () => Promise<string> };
    reconnection: EndpointReconnect;
    connection: { bindConnection(): Promise<void>; connectAndBind(): Promise<void> };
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
  assert.equal(attempts, stdout === "exchange-unanswered" ? 2 : 1);
  await Promise.resolve();
  lifecycle.stopped = true;
  reconnection.kickBackoff();
  await sleeping;
  await ep.stop();
}

{
  const { ep, sleeping } = sleepingEndpoint();
  const activeTurns = new Map([["current", { surfaced: true, payload: "keep working" }]]);
  const agent = { config: { managerInstanceId: "manager" }, ep, activeTurns, settledTurns: new Map(), quiesced: false, _stopping: false };
  const before = structuredClone(activeTurns);
  const ended = { ...agent, settledTurns: new Map([["last", { once: true }]]) };
  assert.equal(MeshAgent.prototype.retryAfterManagerRecovery.call(ended as unknown as MeshAgent), false, "an agent whose run is over ignores the hint");
  assert.equal(MeshAgent.prototype.retryAfterManagerRecovery.call(agent as unknown as MeshAgent), true);
  await sleeping;
  assert.deepEqual(activeTurns, before, "the hint must not change the active turn");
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
