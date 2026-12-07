/** Run after building. Real device login, built CLI, auth daemon, and broker. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { toNodeHandler } from "better-auth/node";
import { bearer, deviceAuthorization, jwt } from "better-auth/plugins";
import { decodeJwt } from "jose";
import { jetstreamManager } from "@nats-io/jetstream";
import { AUTH_ENDPOINT, createSpaceAuth, dialerFor, DISPLAY_LABEL_PERMISSION_DENIED, epCall, epRequestSubject, isPublishPermissionDenied, mintLifecycleUid, newIdentity, registryListingCaller,
  resolveDisplayLabelCall, standaloneConnectOpts, type EpCaller } from "@cotal-ai/core";
import { authDir, recordMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret } from "../src/index.js";
import { establishIdpSession } from "../src/login.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { loadAuthServiceInfo, loadCalloutAuth, loadServiceKeys } from "../src/store.js";
import { approveDevice } from "./_device-approval.js";
import { checkDisplayLabelBrokerFaults } from "./_display-label-broker-faults.js";
import { AUTH_CONTRACTS } from "../src/auth-service-contract.js";
import { chatHolderHash } from "../src/chat-session-authority.js";
import { openPublishDenialWatch } from "../../../packages/core/src/endpoint-publish-denial.js";

const suite = createSuite();
const run = promisify(execFile);
const temp = mkdtempSync(join(tmpdir(), "cotal-tags-"));
const root = join(temp, "root"), home = join(temp, "home"), xdg = join(home, "xdg");
for (const path of [join(root, ".cotal"), home, xdg]) mkdirSync(path, { recursive: true, mode: 0o700 });
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
const server = `nats://127.0.0.1:${await freePort()}`;
const space = `labels-${process.pid}`;
const dir = userAuthStateDir(root, space);
const store = workspaceSecretStore(root);
const channel = "labels.shared";
const deadlineMs = 4000;
const commands = ["label-add", "label-remove", "label-set", "label-list"];

async function cli(...args: string[]) {
  assertSmokeSandboxDown(sandbox, args, { cwd: root, env });
  try {
    const result = await run(process.execPath, [bin, ...args], { cwd: root, env, timeout: 45_000 });
    return { code: 0, out: result.stdout + result.stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof e.code !== "number") throw error;
    return { code: e.code, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

let handler: ReturnType<typeof toNodeHandler>;
const idp = createServer((req, res) => handler(req, res));
await new Promise<void>((ready) => idp.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;
const auth = betterAuth({ baseURL: origin, secret: "smoke-only-labels-idp-secret-for-local-test",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [jwt({ jwt: { issuer: origin, audience: origin } }), bearer(), deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === "cotal-cli" })],
});
handler = toNodeHandler(auth);

async function signUp(name: string) {
  const { headers, response } = await auth.api.signUpEmail({ returnHeaders: true,
    body: { email: `${name}@example.test`, password: "smoke-only-password", name } });
  return { sub: response.user.id, cookie: headers.get("set-cookie")!.split(";")[0]! };
}

async function idpTokenFor(person: Awaited<ReturnType<typeof signUp>>) {
  const jwtRes = await fetch(`${base}/token`, { headers: { cookie: person.cookie } });
  assert.equal(jwtRes.status, 200);
  return (await jwtRes.json() as { token: string }).token;
}

async function connectAs(person: Awaited<ReturnType<typeof signUp>>, caller: EpCaller) {
  return connectIssued(caller, { idpToken: await idpTokenFor(person), actor: caller.actor });
}

async function connectIssued(caller: EpCaller, proof: Record<string, string>) {
  const sentinelCreds = (await loadCalloutAuth(store, space))!.sentinelCreds;
  const { token } = await postAuth<{ token: string }>("/exchange", proof);
  const { nc, opts } = await connectBearer(token, sentinelCreds);
  const issued = await registryListingCaller(nc, space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
  assert.ok(issued, "ordinary user-auth listing issuance already exists");
  const credential = { bearer: token, caller, connId: String(opts.name) };
  return { nc, issued, call: async (command: string, args: Record<string, unknown>, useIssued = true) => {
    if (!useIssued) return epCall(nc, space, { mode: "one" }, { endpoint: "auth", command, args, caller, contract: AUTH_CONTRACTS[command]! },
      { deadlineMs, currentEpoch: async () => 0 });
    const action = command.slice("label-".length) as "add" | "remove" | "set" | "list";
    return (await resolveDisplayLabelCall(nc, space, credential, action, deadlineMs))(args);
  } };
}

function sendAuth(path: string, proof: Record<string, unknown>, headers?: Record<string, string>) {
  const info = loadAuthServiceInfo(dir)!;
  return fetch(`${info.url}${path}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}`, ...headers },
    body: JSON.stringify(proof),
  });
}

async function postAuth<T>(path: string, proof: Record<string, unknown>): Promise<T> {
  const response = await sendAuth(path, proof);
  assert.equal(response.status, 200, `${path} must accept the fixture proof`);
  return await response.json() as T;
}

async function connectBearer(token: string, sentinelCreds: string) {
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(server)({ ...opts, servers: server, reconnect: false });
  connections.push(nc);
  return { nc, opts };
}

const connections: Awaited<ReturnType<ReturnType<typeof dialerFor>>>[] = [];

async function checkEdits(alpha: Awaited<ReturnType<typeof connectAs>>, beta: Awaited<ReturnType<typeof connectAs>>) {
  async function check(label: string, call: Promise<Awaited<ReturnType<typeof alpha.call>>>, expected: unknown) {
    const result = await call.catch((e: unknown) => e);
    try { assert.deepEqual((result as Awaited<typeof call>).reply?.data, expected); suite.check(label, true); }
    catch { suite.check(label, false, result); }
  }
  await check("direct alpha adds to the CLI's labels", alpha.call("label-add", { channel, tag: "status:old" }),
    { channel, labelVersion: 2, status: "stored" });
  await check("direct beta replaces alpha's value", beta.call("label-set", { channel, tag: "status:new" }),
    { channel, labelVersion: 3, status: "stored" });
  await check("direct beta removes the CLI's label", beta.call("label-remove", { channel, tag: "triage" }),
    { channel, labelVersion: 4, status: "stored" });
  await check("direct alpha lists the shared version", alpha.call("label-list", { channel }),
    { channel, labelVersion: 4, labels: ["status:new"] });
  await check("other channel version starts independently", alpha.call("label-add", { channel: "labels.other", tag: "triage" }),
    { channel: "labels.other", labelVersion: 1, status: "stored" });
  await check("other channel leaves the original version alone", alpha.call("label-list", { channel }),
    { channel, labelVersion: 4, labels: ["status:new"] });
}

async function refused(call: ReturnType<Awaited<ReturnType<typeof connectAs>>["call"]>) {
  try { return (await call).reply.error?.code === "permission-denied"; }
  catch (error) { return (error as { code?: string }).code === "permission-denied"; }
}

async function checkPrivateNamespace(nc: Awaited<ReturnType<typeof connectAs>>["nc"]) {
  const subject = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}`;
  const body = new TextEncoder().encode(JSON.stringify({ last_by_subj: `$KV.cotal_display_labels_${space}.channel.${channel}` }));
  try {
    await nc.request(subject, body, { timeout: 2000 });
    suite.check("the tags credential has no raw label store read", false);
  } catch (error) {
    suite.check("the tags credential has no raw label store read", isPublishPermissionDenied(error), error);
  }
}

async function checkManaged(parent: EpCaller, mode: "parentless" | "alias" | "conversation") {
  const { owner } = parent;
  const actor = mode === "conversation" ? `pa_${"b".repeat(26)}` : newIdentity().id;
  const uid = mintLifecycleUid();
  const grant = await cotalAuthProvider.grantAgent({ store, dir, space, broker: { server }, owner, actor,
    lifecycleUid: uid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [],
    ...(mode === "alias" ? { parent: `${owner}.${parent.actor}` } : {}), custody: { kind: "foreground" }, fresh: true });
  try {
    const managed = await connectIssued({ owner, actor, uid }, { owner, actor, actorToken: grant.actorToken });
    const { reply } = await managed.call("label-add", { channel, tag: mode === "conversation" ? "unapproved" : "managed" });
    const expected = { v: 1, id: reply.id, ok: false,
      error: { code: "permission-denied", message: DISPLAY_LABEL_PERMISSION_DENIED, outcome: "not-executed" } };
    const cells = {
      parentless: "a parentless managed caller cannot edit with tags without a verified delegation",
      alias: "the real local managed exchange cannot edit with an alias-only delegation",
      conversation: "a conversation-shaped grant without an approval binding cannot edit with tags",
    };
    suite.check(cells[mode], isDeepStrictEqual(reply, expected), reply);
    await managed.nc.close();
  } finally { await cotalAuthProvider.revokeAgent({ dir, owner, actor, lifecycleUid: uid }); }
}

async function checkOldConversation({ owner, actor: parent }: EpCaller) {
  const actor = `pa_${"a".repeat(26)}`;
  const lifecycleUid = mintLifecycleUid();
  const grant = { scope: [], role: null, allowSubscribe: [channel], allowPublish: [], subscribe: [], endpoints: [] };
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir, space, broker: { server }, owner, actor, lifecycleUid,
    scope: grant.scope, allowSubscribe: grant.allowSubscribe, allowPublish: grant.allowPublish,
    parent: `${owner}.${parent}`, custody: { kind: "foreground" }, fresh: true });
  const proof = { owner, actor, actorToken };
  try {
    const managed = await connectIssued({ owner, actor, uid: lifecycleUid }, proof);
    const label = managed.call("label-add", { channel, tag: "no-write" });
    const refusal = await label.then(result => result.reply, (error: unknown) => {
      const { code, outcome } = error as { code?: string; outcome?: string };
      return { code, outcome };
    });
    suite.check("the existing pa_ lifecycle without tags cannot add a label", isDeepStrictEqual(refusal, { code: "permission-denied", outcome: "not-executed" }), refusal);
    for (const [label, scope, status, result] of [
      ["exact resume of a grant without tags mints nothing", [], 200, "resumed"],
      ["resume cannot add tags to an existing grant", ["tags"], 401, "refused"],
    ] as const) {
      const response = await sendAuth("/exchange", { ...proof, conversationResume: { v: 1, lifecycleUid, grant: { ...grant, scope } } }, { "cotal-conversation-resume": "1" });
      const answer = { status: response.status, body: await response.json() as unknown };
      suite.check(label, isDeepStrictEqual(answer, { status, body: { v: 1, lifecycleUid, status: result } }));
    }
    await managed.nc.close();
  } finally { await cotalAuthProvider.revokeAgent({ dir, owner, actor, lifecycleUid }); }
}

async function checkRestrictedBearers(parent: EpCaller, idpToken: string) {
  const { sentinelCreds } = (await loadCalloutAuth(store, space))!;
  const holderProof = randomBytes(32).toString("base64url");
  const chat = await postAuth<{ actor: string; lifecycleUid: string }>("/chat-session/open", {
    idpToken, holderHash: chatHolderHash(holderProof), read: [channel], post: [], ttlSec: 60,
  });
  try {
    const bare = await postAuth<{ token: string }>("/chat-session/bearer", { idpToken, actor: chat.actor, holderProof });
    const view = await postAuth<{ token: string }>("/exchange", { idpToken, actor: parent.actor, view: "admin" });
    for (const [label, token, caller] of [
      ["a bare channel-readable chat session", bare.token, { owner: parent.owner, actor: chat.actor, uid: chat.lifecycleUid }],
      ["a dashboard admin view from an actor with tags", view.token, parent],
    ] as const) {
      const { nc, opts } = await connectBearer(token, sentinelCreds);
      const issued = await registryListingCaller(nc, space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
      const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: AUTH_ENDPOINT, command: "label-add", caller: issued ?? caller,
        nonce: randomBytes(18).toString("base64url") });
      const watch = openPublishDenialWatch(nc, subject, error => error, "display label publish");
      try {
        const denied = watch.denied.catch((error: unknown) => isPublishPermissionDenied(error));
        nc.publish(subject, "{}");
        const result = await Promise.race([denied, nc.flush().then(() => new Promise<false>(resolve => setImmediate(() => resolve(false))))]);
        suite.check(`${label} cannot publish a label change`, result === true, result);
      } finally { watch.release(); await nc.close(); }
    }
  } finally {
    await postAuth("/chat-session/retire", { idpToken, actor: chat.actor, lifecycleUid: chat.lifecycleUid, holderProof });
  }
}

async function checkHistory(expected: readonly EpCaller[]) {
  const bucket = `cotal_display_labels_${space}`;
  const stream = `KV_${bucket}`;
  const next_by_subj = `$KV.${bucket}.channel.${channel}`;
  const keys = (await loadServiceKeys(store, space))!;
  const reader = await openAuthorityClient({ server, space, dataAccount: keys.dataAccount, log: console.error,
    label: "smoke:label-audit-reader", grants: (id) => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    let seq = 1;
    const audit = [];
    for (const [index, caller] of expected.entries()) {
      const request = { seq, next_by_subj };
      const entry = await jsm.streams.getMessage(stream, request);
      assert.ok(entry);
      const row = entry.json<{ version: number; audit: { principal: EpCaller & { kind: string; generation: string } } }>();
      const p = row.audit.principal;
      audit.push({ version: row.version, identity: p.owner === caller.owner && p.actor === caller.actor && p.uid === caller.uid,
        kind: p.kind, issued: /^[a-f0-9]{32}$/.test(p.generation) });
      seq = entry.seq + 1;
      assert.equal(row.version, index + 1);
    }
    suite.check("the CLI and direct edits retain their distinct verified people and issued generations", audit.every(p => p.identity && p.issued && p.kind === "person"), audit);
  } finally { await reader.close(); }
}

try {
  const open = await cli("up", "--open", "--no-manager", "--server", server, "--space", space);
  assert.equal(open.code, 0, open.out);
  const unsupported = await cli("tags", "list", channel, "--space", space, "--json");
  suite.check("the built CLI names unsupported open mode", unsupported.code === 2 && /display labels/i.test(unsupported.out), unsupported);
  const staticSpace = `${space}-static`;
  const staticRoot = join(temp, "static");
  mkdirSync(authDir(staticRoot), { recursive: true, mode: 0o700 });
  saveSpaceAuth(authDir(staticRoot), await createSpaceAuth(staticSpace));
  const priorHome = process.env.COTAL_HOME;
  try {
    process.env.COTAL_HOME = home;
    recordMesh({ space: staticSpace, server: `nats://127.0.0.1:${await freePort()}`, root: staticRoot, mode: "auth", ts: new Date().toISOString() });
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
  }
  const staticResult = await cli("tags", "list", channel, "--space", staticSpace, "--json");
  suite.check("the built CLI names unsupported static mode", staticResult.code === 2 && /display labels/i.test(staticResult.out), staticResult);
  const down = await cli("down", "--yes");
  assert.ok(down.code === 0 || down.code === 4, down.out);
  const up = await cli("up", "--user-auth", "--idp", base, "--detach", "--no-manager", "--server", server, "--space", space);
  if (up.code !== 0) {
    for (const log of readdirSync(join(root, ".cotal")).filter(name => /^auth-service\..+\.log$/.test(name)))
      console.error(readFileSync(join(root, ".cotal", log), "utf8").split("\n").slice(-25).join("\n"));
  }
  assert.equal(up.code, 0, up.out);
  const [alpha, beta] = await Promise.all([signUp("alpha"), signUp("beta")]);
  await establishIdpSession({ dir: home, idpUrl: base, clientId: "cotal-cli", onPrompt: (p) => approveDevice({ base, origin, cookie: alpha.cookie }, p.userCode) });
  const ownerSecret = (await loadOwnerSecret(store, space))!;
  const grant = (person: typeof alpha, actor: string, scope: string[], allowSubscribe: string[], lifecycleUid?: string) => {
    const owner = deriveOwnerForIdpSubject(ownerSecret, origin, person.sub);
    const row = grantActor(dir, { owner, actor, scope, allowSubscribe, allowPublish: [], ...(lifecycleUid ? { lifecycleUid } : {}) });
    return { owner, actor, uid: row.lifecycleUid! };
  };
  const a = grant(alpha, "cli", [], [">"]);
  const old = await connectAs(alpha, a);
  const upgrade = await cli("tags", "list", channel, "--json");
  suite.check("an older credential is refused with sign-in guidance", upgrade.code === 2 && /sign in again/i.test(upgrade.out), upgrade);
  grant(alpha, "cli", ["admin", "tags"], [">"], a.uid);
  const seed = await cli("channel", "set", channel, "--desc", "Shared display labels", "--plain");
  assert.equal(seed.code, 0, seed.out);
  const add = await cli("tags", "add", `#${channel}`, "triage", "--plain");
  const list = await cli("tags", "list", channel, "--plain");
  const duplicate = await cli("tags", "add", channel, "triage", "--json");
  const json = await cli("tags", "list", channel, "--json");
  console.log("add:", add.out.trim(), "\nlist:", list.out.trim());
  suite.check("signed-in built CLI adds", add.code === 0 && add.out.includes(`saved for #${channel} (label version 1)`), add);
  suite.check("signed-in built CLI lists in plain", list.code === 0 && list.out.includes(`#${channel} (label version 1)`) && /^\s*triage$/m.test(list.out), list);
  suite.check("built CLI reports a no-op in JSON", duplicate.code === 0 && /"outcome":"no-op"/.test(duplicate.out), duplicate);
  suite.check("built CLI lists in JSON", json.code === 0 && /"labels":\["triage"\]/.test(json.out), json);
  suite.check("invalid target and bare set are usage errors", (await cli("tags", "list", "labels.*")).code === 1 && (await cli("tags", "set", channel, "triage")).code === 1);
  const first = await connectAs(alpha, a);
  const b = grant(beta, "cli", ["tags"], [">"]);
  const second = await connectAs(beta, b);
  const limited = await connectAs(beta, grant(beta, "limited", ["tags"], ["elsewhere"]));
  const noTags = await connectAs(beta, grant(beta, "no_tags", [], [">"]));
  await checkEdits(first, second);
  await checkHistory([a, a, b, b]);
  await checkPrivateNamespace(first.nc);
  const forged = await first.call("label-add", { channel, tag: "forgery", owner: b.owner }).catch((e: unknown) => e);
  suite.check("label command rejects a body-supplied identity", (forged as { code?: string }).code === "bad-request");
  await checkManaged(a, "alias");
  await checkManaged(a, "parentless");
  await checkManaged(a, "conversation");
  await checkOldConversation(a);
  await checkRestrictedBearers(a, await idpTokenFor(alpha));
  for (const command of commands) {
    const args = { channel, ...(command === "label-list" ? {} : { tag: "test:refused" }) };
    suite.check(`${command}: no tags, despite a live describe and channel access`, await refused(noTags.call(command, args)));
    suite.check(`${command}: tags without channel read`, await refused(limited.call(command, args)));
  }
  suite.check("an already connected credential does not inherit tags", await refused(old.call("label-list", { channel })) && !old.nc.isClosed());
  suite.check("legacy rail does not acquire label access", await refused(first.call("label-list", { channel }, false)));
  grant(alpha, "cli", [], [">"], a.uid);
  suite.check("fresh call is refused after tags withdrawal on the same connection", await refused(first.call("label-list", { channel })) && !first.nc.isClosed());
  grant(beta, "cli", ["tags"], ["elsewhere"], b.uid);
  suite.check("fresh call is refused after read withdrawal on the same connection", await refused(second.call("label-add", { channel, tag: "refused" })) && !second.nc.isClosed());
  grant(beta, "limited", ["tags"], [">"], limited.issued.uid);
  suite.check("current widening cannot enlarge the original read ceiling", await refused(limited.call("label-list", { channel })));
  grant(alpha, "cli", ["admin", "tags"], [">"], a.uid);
  const remove = await cli("channel", "remove", channel, "--yes", "--plain");
  assert.equal(remove.code, 0, remove.out);
  const absent = await cli("tags", "list", channel, "--json");
  suite.check("a saved label record does not surface a removed channel", absent.code === 2 && absent.out.includes("TARGET_NOT_FOUND"), absent);
  const recreate = await cli("channel", "set", channel, "--desc", "Recreated channel", "--plain");
  assert.equal(recreate.code, 0, recreate.out);
  const restored = await cli("tags", "list", channel, "--json");
  suite.check("plain removal preserves labels and version on name reuse", restored.code === 0 && /"labelVersion":4/.test(restored.out) &&
    /"labels":\["status:new"\]/.test(restored.out), restored);
  await checkDisplayLabelBrokerFaults(origin, await idpTokenFor(alpha), await idpTokenFor(beta), suite.check);
} catch (error) {
  suite.check("display labels live fixture completed", false, error);
} finally {
  await Promise.all(connections.map((nc) => nc.close()));
  const stop = await cli("down", "--yes");
  await new Promise<void>((done) => idp.close(() => done()));
  if (stop.code === 0 || stop.code === 4) rmSync(temp, { recursive: true, force: true });
  else suite.check("fixture shutdown confirmed", false, stop);
}
const count = suite.passed() + suite.failed();
if (count !== 50) suite.check(`cell count: ran ${count}, expected 50`, false);
suite.finish();
