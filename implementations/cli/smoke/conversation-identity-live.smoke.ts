/** Real HTTPS discovery, provider authentication and durable personal-identity replay/retirement.
 * The authority and human session are isolated fixtures. This does not claim hosted acceptance. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates, setDefaultCACertificates } from "node:tls";
import type { AddressInfo } from "node:net";
import { privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

const home = mkdtempSync(join(tmpdir(), "cotal-conversation-https-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
const { eventChannel, mintLifecycleUid } = await import("@cotal-ai/core");
const { recordMesh, resolveTargetOrThrow } = await import("@cotal-ai/workspace");
const { cotalAuthProvider } = await import("@cotal-ai/auth");
const { saveIdpSession } = await import("../../auth/src/login.js");
const { checkConversationMaterial, discoverConversationAuthority } = await import("../src/lib/conversation-identity.js");
const { provisionUserApp, releaseUserApp, retireUserApp } = await import("../src/lib/app-user-identity.js");

execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
  "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(home, "server.key"), "-out", join(home, "server.crt")], { stdio: "ignore" });
const ca = readFileSync(join(home, "server.crt"), "utf8");
setDefaultCACertificates([...rootCertificates, ca]);
const key = readFileSync(join(home, "server.key"));
const owner = "u_native_fixture";
let base = "", discoveryMode = "valid", createMode = "valid", retireMode = "terminal";
let publicReads = 0, authenticated = 0, issued = 0, retired = 0;
/** Each request waits for the fixture person. Approving a baseline request approves the concrete
 *  empty selection, so its grant carries `endpoints: []`. */
const requests = new Map<string, { tokenHash: string; approval: { id: string; expiresAt: string; decidedAt?: string }; material?: Record<string, any> }>();
const approve = (requestId: string) => { requests.get(requestId)!.approval.decidedAt = new Date().toISOString(); };
const token = (n: number) => Array.from(randomBytes(n), (byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");
const bundle = () => ({ space: "native_fixture", server: "nats://127.0.0.1:1", tlsRequired: false,
  userAuth: { provider: "cotal", idp: { url: `${base}/idp`, issuer: `${base}/idp`, audience: "cotal-cli" }, endpoints: { url: `${base}/s/native_fixture` } },
  policy: { events: "required" }, sentinelCreds: "fixture-sentinel",
  ...(discoveryMode === "absent" ? {} : { cloudCapabilities: { connectionApproval: { version: 1 }, conversationIdentity: {
    version: discoveryMode === "old" ? 2 : 1,
    url: discoveryMode === "foreign" ? "https://invalid.example/api/spaces/native_fixture/conversation-identities"
      : `${base}/api/spaces/${discoveryMode === "other-space" ? "other" : "native_fixture"}/conversation-identities`,
  } } }),
});
const server = createServer({ key, cert: ca }, async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/s/native_fixture/.well-known/cotal-mesh") {
    publicReads++;
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    return send(200, bundle());
  }
  authenticated++;
  assert.equal(req.headers.authorization, "Bearer isolated-fixture-human-session");
  assert.equal(req.headers.cookie, undefined);
  if (req.url === "/redirect") { res.writeHead(302, { location: `${base}/must-not-follow` }); res.end(); return; }
  if (req.url === "/must-not-follow") throw new Error("authenticated redirect was followed");
  if (req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.deepEqual(Object.keys(body).sort(), ["label", "requestId", "tokenHash", "v"]);
    assert.match(body.requestId, /^[A-Za-z0-9_-]{22,64}$/);
    assert.match(body.tokenHash, /^[a-f0-9]{64}$/);
    let existing = requests.get(body.requestId);
    if (existing) assert.equal(existing.tokenHash, body.tokenHash);
    if (!existing) {
      existing = { tokenHash: body.tokenHash, approval: { id: token(26), expiresAt: new Date(Date.now() + 600_000).toISOString() } };
      requests.set(body.requestId, existing);
    }
    const { id, expiresAt, decidedAt } = existing.approval;
    if (!decidedAt) return send(202, { v: 1, requestId: body.requestId, status: "pending", approval: { id, url: `${base}/approve/${id}`, expiresAt }, proposed: null });
    if (!existing.material) {
      const actor = `pa_${token(26)}`;
      const lifecycleUid = mintLifecycleUid();
      existing.material = { v: 1, requestId: body.requestId, space: "native_fixture", owner, actor, lifecycleUid,
        grant: { scope: [], role: null, allowSubscribe: [], allowPublish: [eventChannel({ owner, actor })], subscribe: [], endpoints: [] },
        policy: { events: "required" }, sentinelCreds: "fixture-sentinel", exchangeUrl: `${base}/s/native_fixture`,
        retire: { url: `${base}/api/spaces/native_fixture/conversation-identities/${actor}?lifecycleUid=${lifecycleUid}` },
        approval: { id, decidedAt, approved: { v: 1, channels: [], role: null, capabilities: [], endpoints: [] } } };
      issued++;
    }
    if (createMode === "drop") { req.socket.destroy(); return; }
    return send(200, existing.material);
  }
  if (req.method === "DELETE") {
    const exact = [...requests.values()].find(({ material }) => material?.retire.url === `${base}${req.url}`)?.material;
    assert(exact, "retirement must name one issued lifecycle");
    if (retireMode === "unconfirmed") return send(503, { error: "fixture revoke may already have happened" });
    retired++;
    return send(retireMode === "pending" ? 202 : 200, { v: 1, actor: exact.actor, lifecycleUid: exact.lifecycleUid,
      phase: retireMode === "pending" ? "release" : "terminal", complete: retireMode !== "pending" });
  }
  send(404, {});
});
let assertions = 0;
const check = (name: string, test: () => unknown | Promise<unknown>) => Promise.resolve().then(test).then(() => { assertions++; console.log(`  ✓ ${name}`); });
try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const registration = bundle();
  recordMesh({ space: registration.space, server: registration.server, root: join(home, "workspace"), mode: "user", origin: "manual", ts: new Date().toISOString(),
    userAuth: registration.userAuth, policy: registration.policy as { events: "required" } });
  saveIdpSession(home, `${base}/idp`, { token: "isolated-fixture-human-session", sub: "isolated-human", expiresAt: Math.floor(Date.now() / 1000) + 600 });
  const target = await resolveTargetOrThrow({ space: "native_fixture" });
  /** Connect, with the fixture person approving a new request; a replay of an issued one needs none. */
  const connect = async (name: string, session: string) => {
    let r = await provisionUserApp(target, name, session, true);
    if ("pending" in r) {
      approve(r.pending.requestId);
      r = await provisionUserApp(target, name, session, true);
    }
    assert(!("pending" in r), "an approved request connects");
    return r;
  };
  await check("native identity is required before effects", async () => {
    await assert.rejects(provisionUserApp(target, "alice", undefined, true), /native session/);
    assert.equal(authenticated, 0);
  });
  await check("required events refuse before authenticated effects", async () => {
    await assert.rejects(provisionUserApp(target, "alice", "session-a", false), /real native/);
    assert.equal(authenticated, 0);
  });
  for (const mode of ["absent", "old", "foreign", "other-space"]) {
    await check(`${mode} capability refuses before authenticated effects`, async () => {
      discoveryMode = mode;
      await assert.rejects(provisionUserApp(target, "alice", "session-a", true));
      assert.equal(authenticated, 0);
    });
  }
  discoveryMode = "valid";
  const a = await connect("alice", "session-a");
  await check("create persists private secret before authenticated POST", () => {
    assert.equal(issued, 1);
    const record = JSON.parse(readFileSync(join(a.retire.dir, "identity.json"), "utf8"));
    assert.equal(requests.get(record.requestId)?.tokenHash, createHash("sha256").update(record.token).digest("hex"));
    assert.equal(a.env.COTAL_EVENTS_REQUIRED, "1");
    assert.equal(a.env.COTAL_ALLOW_SUBSCRIBE, "");
    assert.equal(a.env.COTAL_SUBSCRIBE, "");
    assert(!JSON.stringify(a).includes(record.token));
  });
  const replay = await connect("alice", "session-a");
  await check("same conversation replays one lifecycle without rotating", () => { assert.deepEqual(replay, a); assert.equal(issued, 1); });
  const b = await connect("alice", "session-b");
  await check("another conversation has a distinct principal and files", () => {
    assert.notEqual(b.env.COTAL_ACTOR, a.env.COTAL_ACTOR);
    assert.notEqual(b.env.COTAL_LIFECYCLE_UID, a.env.COTAL_LIFECYCLE_UID);
    assert.notEqual(b.retire.dir, a.retire.dir);
    assert.equal(issued, 2);
  });
  const authority = await discoverConversationAuthority(target);
  const saved = JSON.parse(readFileSync(join(a.retire.dir, "identity.json"), "utf8"));
  for (const [label, mutate] of [
    ["scope", (m: any) => { m.grant.scope = ["spawn"]; }],
    ["role", (m: any) => { m.grant.role = "default"; }],
    ["ordinary channel", (m: any) => { m.grant.allowPublish.push("general"); }],
    ["sibling event", (m: any) => { m.grant.allowPublish = [b.env.COTAL_ALLOW_PUBLISH]; }],
    ["self subscription", (m: any) => { m.grant.subscribe = m.grant.allowPublish; }],
    ["exchange", (m: any) => { m.exchangeUrl = `${base}/other`; }],
    ["sentinel", (m: any) => { m.sentinelCreds = "another-sentinel"; }],
    ["retirement", (m: any) => { m.retire.url = `${base}/other`; }],
    ["policy", (m: any) => { delete m.policy; }],
    ["secret in response", (m: any) => { m.actorToken = "not-accepted"; }],
  ] as const) {
    await check(`reject broadened or mismatched ${label}`, () => {
      const material = structuredClone(saved.remote.material);
      mutate(material);
      assert.throws(() => checkConversationMaterial(material, authority, saved.requestId));
      if (label === "policy") assert.deepEqual(checkConversationMaterial(material, authority, saved.requestId, undefined, undefined, "retire"), material);
      else assert.throws(() => checkConversationMaterial(material, authority, saved.requestId, undefined, undefined, "retire"));
    });
  }
  await check("provider refuses authenticated redirects", async () => {
    await assert.rejects(cotalAuthProvider.requestConversationIdentity!({ url: `${base}/redirect`, idpUrl: `${base}/idp`, method: "DELETE" }), /redirect/);
  });
  createMode = "drop";
  await check("lost issue response retains its original request", async () => {
    const first = await provisionUserApp(target, "charlie", "session-c", true);
    assert("pending" in first);
    approve(first.pending.requestId);
    await assert.rejects(provisionUserApp(target, "charlie", "session-c", true), /outcome is unknown/);
    assert.equal(issued, 3);
  });
  createMode = "valid";
  const c = await connect("charlie", "session-c");
  await check("retry after lost response creates no second identity", () => { assert.equal(issued, 3); assert(c.env.COTAL_ACTOR); });
  retireMode = "pending";
  await check("202 keeps pending identity and secret", async () => {
    await assert.rejects(retireUserApp(a.retire.dir), /pending/);
    assert(readdirSync(a.retire.dir).includes("actor.token"));
    releaseUserApp(a.retire.dir);
    assert(readdirSync(a.retire.dir).includes("actor.token"), "release must not discard a pending retirement's secret");
  });
  await check("pending retirement cannot recreate its conversation", async () => {
    await assert.rejects(provisionUserApp(target, "alice", "session-a", true), /retirement is pending/);
    assert.equal(issued, 3);
  });
  retireMode = "unconfirmed";
  await check("503 keeps exact retirement retry material", async () => {
    await assert.rejects(retireUserApp(a.retire.dir));
    assert(readdirSync(a.retire.dir).includes("identity.json"));
  });
  retireMode = "terminal";
  await retireUserApp(a.retire.dir);
  await check("terminal retirement removes only that conversation's files", () => {
    assert(!readdirSync(join(home, "app-identities")).includes(a.retire.dir.split("/").at(-1)!));
    assert(readdirSync(b.retire.dir).includes("actor.token"));
  });
  const reconnected = await connect("alice", "session-a");
  await check("a confirmed departure permits a fresh reconnect request", () => {
    assert.notEqual(reconnected.env.COTAL_ACTOR, a.env.COTAL_ACTOR);
    assert.equal(issued, 4);
  });
  await retireUserApp(reconnected.retire.dir);
  const d = await connect("delta", "session-d");
  retireMode = "pending";
  await assert.rejects(retireUserApp(d.retire.dir), /pending/);
  retireMode = "terminal";
  const d2 = await connect("delta", "session-d");
  await check("reconnect finishes an old retirement before issuing a replacement", () => {
    assert.notEqual(d2.env.COTAL_LIFECYCLE_UID, d.env.COTAL_LIFECYCLE_UID);
    assert.equal(issued, 6);
  });
  await retireUserApp(d2.retire.dir);
  await retireUserApp(b.retire.dir);
  await retireUserApp(c.retire.dir);
  assert.equal(assertions, 28);
  assert(publicReads > 0 && retired >= 3);
  console.log(`conversation-identity-live: ${assertions} checks passed; isolated HTTPS only, no production login or identity`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  setDefaultCACertificates(rootCertificates);
  rmSync(home, { recursive: true, force: true });
}
