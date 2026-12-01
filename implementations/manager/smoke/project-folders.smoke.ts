import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// A launcher starts a project on a Manager's host in a new empty folder (make-dir), through a
// person's spawn-scoped manager-caller view minted by the real auth service and enforced by the
// broker. Every cell runs and is counted.
const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
const { createServer } = await import("node:http");
const { createRequire } = await import("node:module");
const { mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, symlinkSync, existsSync } = await import("node:fs");
const { join } = await import("node:path");
const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const { mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, permissionsFor } = core;
const { connect } = await import("@nats-io/transport-node");
const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject } = auth;
const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
const { bootDeliveryDaemon } = await import("./_boot-delivery.js");
const { nativeRemoteManager } = await import("./_native-remote-manager.js");
const { emitSentinel } = await import("@cotal-ai/smoke-kit");
// A Manager runs as the cotal binary, and this suite must never be the entry a seat re-runs.
process.argv[1] = new URL("../../../bin/cotal.ts", import.meta.url).pathname;

let passed = 0, failed = 0;
const cell = (name: string, ok: boolean, seen?: unknown) => {
  if (ok) { passed++; console.log("PASS " + name); return; }
  failed++; console.log("FAIL " + name + (seen === undefined ? "" : " - " + JSON.stringify(seen)));
};
const managerRows = (rows: string[]) => rows.flatMap((row) => {
  const m = /\.ep\.(one|all|inst)\.manager\.(.+)$/.exec(row);
  if (!m) return [];
  const rest = m[2]!.split(".");
  return [m[1] === "inst" ? { route: "inst", instanceId: rest[0], command: rest[1] } : { route: m[1], instanceId: undefined, command: rest[0] }];
});

const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(pair.publicKey), kid: "folders-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => { if (q.url !== "/api/auth/jwks") { s.writeHead(404); s.end(); return; } s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = "http://127.0.0.1:" + (idp.address() as import("node:net").AddressInfo).port;
const jwt = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
const fx = await startHostedAuthFixture("folders-probe", 1); const a = fx.accounts[0]!;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: origin + "/api/auth", issuer: origin, audience: origin, jwksUri: origin + "/api/auth/jwks" }), { mode: 0o600 });
const root = join(fx.dir, "participant"), delegatedRoot = join(fx.dir, "delegated");
mkdirSync(join(root, ".cotal"), { recursive: true }); mkdirSync(delegatedRoot);
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
grantActor(a.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "reader", lifecycleUid: mintLifecycleUid(), scope: [], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner: otherOwner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner: otherOwner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
const token = await jwt("owner"), otherToken = await jwt("other");
registry.register({ kind: "connector", name: "folders-probe", requires: ["node"], buildLaunch: () => { throw new Error("project-folders: nothing is launched"); } } as import("@cotal-ai/core").Connector);
const neverSpawn = (): never => { throw new Error("project-folders: nothing is launched"); };
registry.register({ kind: "runtime", name: "folders-delegated", available: () => true,
  create: () => ({ kind: "folders-delegated", streamsTerminal: false, spawn: neverSpawn, spawnDelegated: neverSpawn }) } as import("@cotal-ai/core").RuntimeProvider);

let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let participant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let delegated: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
const callers: Awaited<ReturnType<typeof connect>>[] = [];
try {
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: a.space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false } });
  const humanCall = (idpToken: string) => async (request: any) => { const response = await fetch(service!.publicUrl + "/manager-service-authority", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) }); const body = await response.json() as any; if (!response.ok) throw new Error("authority refused " + request.kind + ": " + body.error); return body; };
  participant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall(token) });
  delegated = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: delegatedRoot, exchangeUrl: service.publicUrl!, execution: "runtime", runtime: "folders-delegated", call: humanCall(otherToken) });
  const iid = participant.state.instanceId;

  const minted = (profile: "manager-caller" | "agent", scope: readonly string[]) => {
    const uid = mintLifecycleUid();
    const perms = permissionsFor(profile, a.space, { owner, actor: "census", connId: "foldersconn00000000", lifecycleUid: uid } as never,
      (profile === "manager-caller" ? { capabilities: [...scope], lifecycleUid: uid, managerInstanceId: iid } : { capabilities: [...scope], lifecycleUid: uid }) as never) as { pub?: { allow?: string[] } };
    return managerRows(perms.pub?.allow ?? []);
  };
  const spawnRows = minted("manager-caller", ["spawn"]).filter((r) => r.command === "make-dir");
  cell("mint: a spawn view carries make-dir on the pinned instance only",
    spawnRows.length === 1 && spawnRows[0]!.route === "inst" && spawnRows[0]!.instanceId === iid, spawnRows);
  for (const scope of [["run"], [], ["supervise"]])
    cell("mint: a " + JSON.stringify(scope) + " view does not carry make-dir", !minted("manager-caller", scope).some((r) => r.command === "make-dir"));
  cell("mint: a standing spawn-capable agent credential does not carry make-dir",
    !minted("agent", ["spawn", "run"]).some((r) => r.command === "make-dir"));

  const open = async (actor: string, instanceId = iid, idpToken = token, callerOwner = owner) => {
    const response = await fetch(service!.publicUrl + "/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor, view: "manager-caller", managerInstanceId: instanceId }) });
    const body = await response.json() as any;
    assert.equal(response.status, 200, "exchange " + actor + ": " + body.error);
    const options = standaloneConnectOpts({ bearer: body.token, sentinelCreds: a.sentinelCreds, tls: false });
    const nc = await connect({ servers: fx.servers, ...options }); callers.push(nc);
    const issued = await issuedUserCaller(nc, a.space, String(options.name), { owner: callerOwner, actor, uid: (decodeJwt(body.token) as any).act.lifecycleUid });
    return { nc, instanceId, service: await resolveService(nc, a.space, "manager", issued, { instanceId }) };
  };
  type Outcome = { kind: "answered"; data: any } | { kind: "manager-refused"; code: string; error: any } | { kind: "broker-refused" } | { kind: "error"; message: string };
  const call = async (c: Awaited<ReturnType<typeof open>>, command: string, args?: Record<string, unknown>, deadlineMs = 20000): Promise<Outcome> => {
    try {
      const r = await invokeCommand(c.nc, a.space, c.service, command, args, { deadlineMs });
      return r.reply.ok ? { kind: "answered", data: r.reply.data } : { kind: "manager-refused", code: String(r.reply.error?.code), error: r.reply.error };
    } catch (error) {
      const message = (error as Error).message;
      return /REFUSED BY THE BROKER/.test(message) ? { kind: "broker-refused" } : { kind: "error", message };
    }
  };
  const refused = (o: Outcome, code: string, text?: RegExp) => o.kind === "manager-refused" && o.code === code && (text === undefined || text.test(JSON.stringify(o.error)));
  const launcher = await open("launcher");

  const projects = join(fx.dir, "projects"), alias = join(fx.dir, "projects-alias");
  mkdirSync(projects); symlinkSync(projects, alias);
  const made = await call(launcher, "make-dir", { parent: alias, name: "fresh" });
  cell("make-dir: creates an empty folder and answers its canonical path",
    made.kind === "answered" && made.data.path === join(realpathSync(projects), "fresh") && readdirSync(made.data.path).length === 0, made);
  writeFileSync(join(projects, "fresh", "kept.txt"), "kept");
  const again = await call(launcher, "make-dir", { parent: projects, name: "fresh" });
  cell("make-dir: an existing name is already-exists, not-executed, and the folder is untouched",
    refused(again, "already-exists") && again.kind === "manager-refused" && again.error.outcome === "not-executed" && readFileSync(join(projects, "fresh", "kept.txt"), "utf8") === "kept", again);
  for (const name of [".", "..", "a/b", "a\\b", ""]) {
    const result = await call(launcher, "make-dir", { parent: projects, name });
    cell("make-dir: name " + JSON.stringify(name) + " is not one folder name and is refused", result.kind === "error" || refused(result, "bad-request"), result);
  }
  cell("make-dir: the refused names created nothing", JSON.stringify(readdirSync(projects)) === JSON.stringify(["fresh"]), readdirSync(projects));
  cell("make-dir: a relative parent is refused as a spawn's cwd is",
    refused(await call(launcher, "make-dir", { parent: "relative", name: "x" }), "failed-precondition", /absolute path/));
  cell("make-dir: a missing parent is refused and not created",
    refused(await call(launcher, "make-dir", { parent: join(fx.dir, "missing"), name: "x" }), "failed-precondition") && !existsSync(join(fx.dir, "missing")));

  const reader = await open("reader");
  cell("reader: make-dir is broker-refused", (await call(reader, "make-dir", { parent: projects, name: "x" })).kind === "broker-refused");
  const delegatedCaller = await open("launcher", delegated.state.instanceId, otherToken, otherOwner);
  const elsewhere = join(fx.dir, "elsewhere"); mkdirSync(elsewhere);
  const delegatedRefusals = [
    await call(delegatedCaller, "list-dir", { path: elsewhere }),
    await call(delegatedCaller, "make-dir", { parent: elsewhere, name: "x" }),
  ];
  cell("delegated: make-dir is refused before any host lookup, as list-dir is",
    delegatedRefusals.every((o) => refused(o, "failed-precondition", /starts seats outside this host/)) && new Set(delegatedRefusals.map((o) => JSON.stringify(o))).size === 1 && readdirSync(elsewhere).length === 0, delegatedRefusals);
} catch (error) {
  failed++; console.log("FAIL fixture: " + (error as Error).stack);
} finally {
  for (const nc of callers) await nc.close().catch(() => {});
  await participant?.manager.stop({ withAgents: true });
  await delegated?.manager.stop({ withAgents: true });
  try { await service?.close(); } finally { await delivery?.stop(); await fx.close(); await new Promise<void>((r) => idp.close(() => r())); }
}
console.log("project folders: " + passed + " passed, " + failed + " failed");
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
