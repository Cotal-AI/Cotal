/** Closed remote retained-agent validation policy cells (broker-free). */
import assert from "node:assert/strict";
import { AGENT_LIFECYCLE_HELD, createSpaceAuth, EpEnvelopeError, mintLifecycleUid, newIdentity, parseOptionalRootExpiresAt, parseRemoteManagedAgentEnrollmentResult, parseRemoteRetainedAgentValidationResult, remoteManagerActors, resolveAuthProvider, type RemoteRetainedAgentValidationRequest } from "@cotal-ai/core";
import { recordMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cotalAuthProvider, ensurePinnedIdp, grantActor, saveAuthServiceInfo, saveIdpSession } from "../src/index.js";
import { validateRetainedManagedAgent } from "../src/continuity.js";
import { dispatchManagerAuthorityRequest } from "../src/service.js";
import { authorizeRemoteRetainedAgentValidation, completeRemoteRetainedAgentValidation, parseRemoteRetainedAgentValidationRequest, remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ FAIL: ${name}`, error); }
}
async function rejects(name: string, fn: () => unknown | Promise<unknown>, pattern: RegExp) {
  await cell(name, async () => {
    let error: unknown;
    try { await fn(); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error, "expected a refusal");
    assert.match(error.message, pattern);
  });
}

const space = "demo";
const owner = `u_${"a".repeat(26)}`;
const otherOwner = `u_${"b".repeat(26)}`;
const instanceId = mintLifecycleUid();
const managerLifecycleUid = mintLifecycleUid();
const target = { owner, actor: "worker", lifecycleUid: mintLifecycleUid() };
const identities = {
  supervisor: { id: newIdentity().id },
  executor: { id: newIdentity().id },
  serve: { id: newIdentity().id },
  goalWriter: { id: newIdentity().id },
  sessionLedger: { id: newIdentity().id },
};
const current = { registrationRevision: 11, processEpoch: 7 };
const proofSecret = "host-account-secret";
const registrationProof = remoteManagerCurrentRegistrationProof(proofSecret, owner, {
  space, actor: "cli", instanceId, managerLifecycleUid, identities,
}, current);
const request: RemoteRetainedAgentValidationRequest = {
  v: 1,
  kind: "manager-retained-agent-validation",
  space,
  actor: "cli",
  instanceId,
  managerLifecycleUid,
  requestId: `req${mintLifecycleUid()}`,
  registrationProof,
  serveEpoch: 7,
  identities,
  target,
  actorToken: "actor-secret",
  sentinelCreds: "sentinel-secret",
};
const authority = {
  ...target,
  scope: ["role:worker"],
  allowSubscribe: ["general"],
  allowPublish: ["general"],
  role: "worker",
  parent: `${owner}.cli`,
};
const resultForClient = (
  candidate: RemoteRetainedAgentValidationRequest,
  candidateOwner: string,
  candidateAuthority: typeof authority,
) => ({
  v: 1 as const,
  kind: "manager-retained-agent-validation" as const,
  space: candidate.space,
  owner: candidateOwner,
  actor: candidate.actor,
  instanceId: candidate.instanceId,
  managerLifecycleUid: candidate.managerLifecycleUid,
  requestId: candidate.requestId,
  registrationProof: candidate.registrationProof,
  serveEpoch: candidate.serveEpoch,
  target: candidate.target,
  authority: candidateAuthority,
});
const gate = { state: "open" as const, principal: `${owner}.${remoteManagerActors(instanceId).serve}`, ...current };
const run = (overrides: Partial<Extract<Parameters<typeof authorizeRemoteRetainedAgentValidation>[0], { scope: string[] }>> = {}) => authorizeRemoteRetainedAgentValidation({
  request,
  space,
  owner,
  scope: ["supervise"],
  proofSecret,
  observeManagerGate: async () => gate,
  ...overrides,
});

await rejects("closed parser refuses unknown fields", () => parseRemoteRetainedAgentValidationRequest({ ...request, profile: "provisioner" }), /unknown field/);
await rejects("closed parser refuses extra target fields", () => parseRemoteRetainedAgentValidationRequest({ ...request, target: { ...target, profile: "admin" } }), /target must be exactly/);
await rejects("secret-bearing request is size bounded", () => parseRemoteRetainedAgentValidationRequest({ ...request, actorToken: "x".repeat(4097) }), /bounded wire size/);
await rejects("spawn without supervise cannot validate", () => run({ scope: ["spawn"] }), /scope "supervise"/);
await rejects("another owner cannot be targeted", () => run({ request: { ...request, target: { ...target, owner: otherOwner } } }), /authenticated owner/);
await rejects("another host space cannot be targeted", () => run({ request: { ...request, space: "other" } }), /not this host space/);
await rejects("a stale registration proof is refused", () => run({ request: { ...request, registrationProof: `sha256:${"f".repeat(64)}` } }), /current host registration/);
await rejects("a superseded registration revision is refused", () => run({ observeManagerGate: async () => ({ ...gate, registrationRevision: 12 }) }), /current host registration/);
await rejects("a missing current gate is refused", () => run({ observeManagerGate: async () => null }), /no current open manager gate/);
await rejects("a foreign gate principal is refused", () => run({ observeManagerGate: async () => ({ ...gate, principal: `${owner}.other` }) }), /not serve principal/);
await rejects("a stale serve epoch is refused", () => run({ request: { ...request, serveEpoch: 6 } }), /serve epoch 6 is stale/);
await rejects("host completion cannot return a replacement lifecycle", async () => {
  const retained = await run();
  return completeRemoteRetainedAgentValidation(retained, owner, { ...authority, lifecycleUid: mintLifecycleUid() });
}, /replacement principal or lifecycle/);
await cell("rootExpiresAt may be omitted and, when present, must be a positive safe integer", async () => {
  assert.equal(parseOptionalRootExpiresAt(undefined, "retained agent authority"), undefined);
  assert.equal(parseRemoteRetainedAgentValidationResult({ authority }).rootExpiresAt, undefined);
  assert.equal(parseRemoteManagedAgentEnrollmentResult({ material: {} }).rootExpiresAt, undefined);
  const exp = 1_700_000_000_000;
  assert.equal(parseRemoteRetainedAgentValidationResult({ authority: { ...authority, rootExpiresAt: exp } }).rootExpiresAt, exp);
  assert.equal(parseRemoteManagedAgentEnrollmentResult({ material: { rootExpiresAt: exp } }).rootExpiresAt, exp);
  for (const bad of [0, -1, 1.5, Number.POSITIVE_INFINITY, "1700000000000"])
    assert.throws(() => parseOptionalRootExpiresAt(bad, "retained agent authority"), /positive safe integer/);
  assert.throws(() => parseRemoteRetainedAgentValidationResult({ authority: { ...authority, rootExpiresAt: "no" } }), /positive safe integer/);
  assert.throws(() => parseRemoteManagedAgentEnrollmentResult({ material: { rootExpiresAt: -1 } }), /positive safe integer/);
});
await cell("valid host validation returns only bound coordinates and non-secret authority", async () => {
  const retained = await run();
  const result = completeRemoteRetainedAgentValidation(retained, owner, authority);
  assert.deepEqual(result.authority, authority);
  assert.equal(result.owner, owner);
  assert.deepEqual(result.target, target);
  assert.equal(result.requestId, request.requestId);
  const encoded = JSON.stringify(result);
  assert.equal(encoded.includes(request.actorToken), false);
  assert.equal(encoded.includes(request.sentinelCreds), false);
  assert.deepEqual(Object.keys(result).sort(), [
    "actor", "authority", "instanceId", "kind", "managerLifecycleUid", "owner",
    "registrationProof", "requestId", "serveEpoch", "space", "target", "v",
  ]);
});
await cell("actual host dispatcher runs the fixed provider validation and returns no secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "cotal-retained-rpc-"));
  const dir = userAuthStateDir(root, space);
  const store = workspaceSecretStore(root);
  try {
    ensurePinnedIdp(dir, "http://127.0.0.1:49151/api/auth");
    const auth = await createSpaceAuth(space);
    await cotalAuthProvider.prepareServer({
      store, dir, space, operatorSeed: auth.operator.seed,
      account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    });
    grantActor(dir, { owner, actor: "cli", scope: ["spawn", "supervise", "role:worker"], allowSubscribe: [">"], allowPublish: [">"] });
    const retained = await cotalAuthProvider.grantAgent({ custody: { kind: "foreground" }, store, dir, space,
      owner, actor: target.actor, lifecycleUid: target.lifecycleUid,
      scope: authority.scope, allowSubscribe: authority.allowSubscribe, allowPublish: authority.allowPublish,
      role: authority.role, parent: authority.parent,
    });
    const actualRequest = { ...request, actorToken: retained.actorToken, sentinelCreds: retained.sentinelCreds };
    const result = await dispatchManagerAuthorityRequest({
      space, dir, secrets: store,
      managerServiceAuthority: async () => { throw new Error("wrong dispatcher arm"); },
      maintainRemoteManager: async () => { throw new Error("wrong dispatcher arm"); },
      enrollManagedAgent: async () => { throw new Error("wrong dispatcher arm"); },
      prepareManagedAgentRetirement: async () => { throw new Error("wrong dispatcher arm"); },
      scanManagerGoalIndex: async () => { throw new Error("wrong dispatcher arm"); },
      authorizeManagerAdmin: async () => { throw new Error("wrong dispatcher arm"); },
      admitManagerRun: async () => { throw new Error("wrong dispatcher arm"); },
      issueManagerRunAttempt: async () => { throw new Error("wrong dispatcher arm"); },
      validateRetainedAgent: ({ owner: requestOwner, scope, request: candidate }) =>
        authorizeRemoteRetainedAgentValidation({
          owner: requestOwner, scope, request: candidate, space, proofSecret,
          observeManagerGate: async () => gate,
        }),
      readRetainedRootExpiresAt: async () => undefined,
    }, owner, { request: actualRequest }) as { authority: typeof authority };
    assert.deepEqual(result.authority, authority);
    const local = { store, dir, space, owner, actor: target.actor, actorToken: retained.actorToken, sentinelCreds: retained.sentinelCreds };
    assert.equal((await validateRetainedManagedAgent(local)).rootExpiresAt, undefined);
    assert.equal((await validateRetainedManagedAgent({ ...local, rootExpiresAt: 1_700_000_000_000 })).rootExpiresAt, 1_700_000_000_000);
    await assert.rejects(() => validateRetainedManagedAgent({ ...local, rootExpiresAt: -1 }), /positive safe integer/);
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes(retained.actorToken), false);
    assert.equal(encoded.includes(retained.sentinelCreds), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
await cell("provider client sends one authenticated closed request and refuses redirects", async () => {
  const root = mkdtempSync(join(tmpdir(), "cotal-retained-client-"));
  const priorHome = process.env.COTAL_HOME;
  const priorFetch = globalThis.fetch;
  const idpUrl = "http://127.0.0.1:49152/api/auth";
  const dir = userAuthStateDir(root, space);
  try {
    process.env.COTAL_HOME = join(root, "home");
    ensurePinnedIdp(dir, idpUrl);
    saveIdpSession(process.env.COTAL_HOME, idpUrl, { token: "session-secret", expiresAt: Math.floor(Date.now() / 1000) + 60, sub: "human" });
    const auth = await createSpaceAuth(space);
    await cotalAuthProvider.prepareServer({
      store: workspaceSecretStore(root), dir, space, operatorSeed: auth.operator.seed,
      account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    });
    saveAuthServiceInfo(dir, { url: idpUrl, pid: process.pid, cap: "loopback-cap" });
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, init });
      if (url.endsWith("/token")) return Response.json({ token: "fresh-idp-jwt" });
      return new Response("", { status: 307, headers: { location: "https://other.example/steal" } });
    };
    await rejects("provider redirect refusal keeps retained secrets on the pinned host", () =>
      cotalAuthProvider.validateRemoteRetainedAgent!({ store: workspaceSecretStore(root), dir, request }), /redirects are refused/);
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.url, "http://127.0.0.1:49152/api/auth/manager-service-authority");
    assert.equal(seen[1]!.init?.method, "POST");
    assert.equal(seen[1]!.init?.redirect, "manual");
    assert.equal((seen[1]!.init?.headers as Record<string, string>).authorization, "Bearer loopback-cap");
    assert.deepEqual(JSON.parse(String(seen[1]!.init?.body)), { idpToken: "fresh-idp-jwt", request });
  } finally {
    globalThis.fetch = priorFetch;
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
});
await cell("remote provider derives the fixed authority path and refuses insecure exchange pins before fetch", async () => {
  const root = mkdtempSync(join(tmpdir(), "cotal-retained-remote-client-"));
  const priorHome = process.env.COTAL_HOME;
  const priorFetch = globalThis.fetch;
  try {
    process.env.COTAL_HOME = join(root, "home");
    const sentinelPath = join(root, "sentinel.creds");
    mkdirSync(process.env.COTAL_HOME, { recursive: true });
    writeFileSync(sentinelPath, "sentinel-secret", { mode: 0o600 });
    saveIdpSession(process.env.COTAL_HOME, "https://idp.example/api/auth", { token: "session-secret", expiresAt: Math.floor(Date.now() / 1000) + 60, sub: "human" });
    let fetches = 0;
    globalThis.fetch = async (input, init) => {
      fetches++;
      if (String(input).endsWith("/token")) return Response.json({ token: "fresh-idp-jwt" });
      assert.equal(String(input), "https://mesh.example/base/manager-service-authority");
      assert.deepEqual(JSON.parse(String(init?.body)), { idpToken: "fresh-idp-jwt", request });
      return Response.json(resultForClient(request, owner, authority));
    };
    const record = (url: string, managerAuthorityUrl: string) => recordMesh({
      space, server: "wss://mesh.example/nats", root, mode: "user", origin: "manual", ts: new Date().toISOString(),
      userAuth: {
        provider: "cotal", remote: true,
        idp: { url: "https://idp.example/api/auth", issuer: "https://idp.example", audience: "cotal" },
        endpoints: { url, managerAuthorityUrl }, sentinelCredsPath: sentinelPath,
      },
    });
    record("https://mesh.example/base", "https://evil.example/steal");
    const accepted = await cotalAuthProvider.validateRemoteRetainedAgent!({ store: workspaceSecretStore(root), dir: userAuthStateDir(root, space), request });
    assert.equal(accepted.requestId, request.requestId);
    assert.equal(fetches, 2);
    record("http://mesh.example/base", "https://mesh.example/base/manager-service-authority");
    fetches = 0;
    await rejects("plaintext remote exchange pin is refused before any secret-bearing fetch", () =>
      cotalAuthProvider.validateRemoteRetainedAgent!({ store: workspaceSecretStore(root), dir: userAuthStateDir(root, space), request }), /non-HTTPS exchange/);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
});

await cell("every shared provider method decodes manager-authority answers from a loopback endpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "cotal-authority-transport-"));
  const priorEnv = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME };
  let answer = { status: 200, type: "application/json", body: "{}", location: "" };
  const server = createServer((req, res) => {
    if (req.url === "/token") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "fresh-idp-jwt" }));
    if (req.url !== "/manager-service-authority") return void res.writeHead(404).end();
    res.writeHead(answer.status, { "content-type": answer.type, ...(answer.location ? { location: answer.location } : {}) }).end(answer.body);
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const key of ["HOME", "XDG_CONFIG_HOME", "COTAL_HOME"] as const) process.env[key] = join(root, key);
    recordMesh({
      space, server: "nats://127.0.0.1:4222", root, mode: "user", origin: "manual", ts: new Date().toISOString(),
      userAuth: { provider: "cotal", remote: true, idp: { url: base, issuer: base, audience: "cotal" }, endpoints: { url: base } },
    });
    saveIdpSession(process.env.COTAL_HOME!, base, { token: "session-secret", expiresAt: Math.floor(Date.now() / 1000) + 60, sub: "human" });
    const provider = resolveAuthProvider();
    assert.equal(provider, cotalAuthProvider);
    const methods = [
      "managerServiceAuthority", "maintainRemoteManager", "scanRemoteManagerGoalIndex", "authorizeRemoteManagerAdmin",
      "validateRemoteRetainedAgent", "requestRemoteRunAdmission", "requestRemoteRunAttempt", "requestRemoteRunRevoke",
      "enrollRemoteManagedAgent", "prepareRemoteManagedAgentRetirement", "requestRemoteManagedAgentRuntime",
    ] as const;
    const outcomes = (next: Partial<typeof answer>) => {
      answer = { status: 200, type: "application/json", body: "{}", location: "", ...next };
      return Promise.all(methods.map((method) => (provider[method]!({ store: workspaceSecretStore(root), dir: userAuthStateDir(root, space), request: { space } as never }) as Promise<unknown>)
        .then((value) => ({ value }), (error: Error) => ({ error: error.message }))));
    };
    const route = `${base.replaceAll(".", "\\.")}/manager-service-authority`;
    await cell("a manager-authority answer whose body is not JSON is refused by every shared provider method", async () => {
      for (const next of [{ type: "text/plain", body: "not json" }, { body: "" }, { status: 502, type: "text/html", body: "<html>bad gateway</html>" }]) {
        const refusal = new RegExp(`^the [a-z -]+ endpoint at ${route} answered HTTP ${next.status ?? 200} with a body that could not be read as JSON$`);
        for (const outcome of await outcomes(next)) assert.match("error" in outcome ? outcome.error : "resolved", refusal);
      }
    });
    await cell("valid JSON answers pass through verbatim and refusals keep the host reason", async () => {
      assert.deepEqual(await outcomes({ body: JSON.stringify({ status: "authorized" }) }), methods.map(() => ({ value: { status: "authorized" } })));
      assert.deepEqual(await outcomes({ body: "{}" }), methods.map(() => ({ value: {} })));
      for (const outcome of await outcomes({ status: 403, body: JSON.stringify({ error: "denied by host" }) }))
        assert.match("error" in outcome ? outcome.error : "resolved", /^signed in, but [a-z -]+ was refused: denied by host$/);
      for (const outcome of await outcomes({ status: 502 }))
        assert.match("error" in outcome ? outcome.error : "resolved", /^signed in, but [a-z -]+ was refused: HTTP 502$/);
      for (const outcome of await outcomes({ status: 302, type: "text/plain", body: "", location: "https://other.example/steal" }))
        assert.match("error" in outcome ? outcome.error : "resolved", /^the [a-z -]+ endpoint answered 302 with redirect Location "https:\/\/other\.example\/steal" - redirects are refused$/);
    });
    await cell("a host 4xx refuses an enrollment as not executed, and a 5xx leaves its outcome open", async () => {
      const enroll = async (next: Partial<typeof answer>) => {
        answer = { status: 200, type: "application/json", body: "{}", location: "", ...next };
        // A real request always carries its target (the type requires it); the 409 branch names its actor.
        return provider.enrollRemoteManagedAgent!({ store: workspaceSecretStore(root), dir: userAuthStateDir(root, space), request: { space, target: { actor: "worker" } } as never }).then(() => undefined, (error: unknown) => error);
      };
      for (const status of [400, 403, 429]) {
        const refused = await enroll({ status, body: JSON.stringify({ error: "denied by host" }) });
        assert.ok(refused instanceof EpEnvelopeError, `HTTP ${status}`);
        assert.equal(refused.code, "permission-denied");
        assert.equal(refused.outcome, "not-executed");
        assert.equal(refused.message, "signed in, but managed agent enrollment was refused: denied by host");
      }
      // A 409 is the host holding the name (#4981): a `conflict`, not executed, with the host's typed
      // held answer riding verbatim when it sent one, and no details when it did not.
      const bare = await enroll({ status: 409, body: JSON.stringify({ error: "denied by host" }) });
      assert.ok(bare instanceof EpEnvelopeError, "HTTP 409");
      assert.equal(bare.code, "conflict");
      assert.equal(bare.outcome, "not-executed");
      assert.equal(bare.message, "signed in, but managed agent enrollment was refused: denied by host");
      assert.equal(bare.details, undefined);
      const held = { agentId: "u_owner.worker", lifecycleUid: mintLifecycleUid(), custody: { state: "known", kind: "remote-manager", managerInstanceId: "m1" }, presence: "online" };
      const typed = await enroll({ status: 409, body: JSON.stringify({ code: "AGENT_LIFECYCLE_HELD", held }) });
      assert.ok(typed instanceof EpEnvelopeError, "HTTP 409 with a held answer");
      assert.equal(typed.code, "conflict");
      assert.equal(typed.outcome, "not-executed");
      assert.deepEqual(typed.details, [{ kind: AGENT_LIFECYCLE_HELD, code: "AGENT_LIFECYCLE_HELD", actor: "worker", held }]);
      for (const status of [500, 502, 503]) {
        const failed = await enroll({ status, body: JSON.stringify({ error: "host broke" }) });
        assert.ok(failed instanceof Error && !(failed instanceof EpEnvelopeError), `HTTP ${status}`);
        assert.equal(failed.message, "signed in, but managed agent enrollment was refused: host broke");
      }
    });
  } finally {
    server.close();
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const expected = 23;
if (pass !== expected || fail !== 0) {
  console.error(`manager retained validation smoke failed: ${pass}/${expected} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`manager retained validation smoke passed: ${pass}/${expected}`);
