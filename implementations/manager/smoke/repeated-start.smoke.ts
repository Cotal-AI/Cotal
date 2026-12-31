/**
 * An agent whose start got no answer from the space's host is started again the same way (SPEC 13.1): a real broker,
 * auth service, delivery daemon and Manager, and agents that are real processes. Only the line between the Manager and
 * the host is the suite's: it loses an answer. What the host refuses is in enrollment-repeat.smoke.ts.
 *
 * Run: pnpm smoke:repeated-start   (needs nats-server on PATH and a full build)
 */
import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
const { createServer } = await import("node:http");
const { createRequire } = await import("node:module");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { fileURLToPath } = await import("node:url");
const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const { EpEnvelopeError, issuedUserCaller, invokeCommand, mintCreds, mintLifecycleUid, newIdentity, registry, resolveService, setupSpaceStreams, standaloneConnectOpts } = core;
const { connect } = await import("@nats-io/transport-node");
const { deriveOwnerForIdpSubject, findManagedActor, grantActor, loadOwnerSecret, newActorToken, startAuthService } = auth;
const { createSuite, privateUserHome } = await import("@cotal-ai/smoke-kit");
const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
const { bootDeliveryDaemon } = await import("./_boot-delivery.js");
const { nativeRemoteManager } = await import("./_native-remote-manager.js");
const { remoteManagerClient } = await import("../dist/index.js");
type Managed = Awaited<ReturnType<typeof nativeRemoteManager>>;

privateUserHome();
const home = mkdtempSync(join(tmpdir(), "cotal-repeated-start-home-"));
process.env.COTAL_HOME = home;
// A Manager runs as the `cotal` binary, and an agent's bearer command runs that entry again.
process.argv[1] = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => Promise<boolean> | boolean, tries = 200) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await wait(100); } return false; };

const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(pair.publicKey), kid: "repeated-idp", alg: "EdDSA", use: "sig" };
let origin = "";
const jwt = () => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject("owner").setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
const idp = createServer((q, s) => { s.writeHead(q.url === "/api/auth/jwks" ? 200 : 404, { "content-type": "application/json" }); s.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const fx = await startHostedAuthFixture("repeated-start", 1), a = fx.accounts[0]!;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
const base = realpathSync(fx.dir), root = join(base, "manager"), controlRoot = join(base, "control"), seats = join(base, "seats");
for (const dir of [join(root, ".cotal", "agents"), controlRoot, seats]) mkdirSync(dir, { recursive: true });
const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(controlRoot, a.space);
const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, origin, "owner");
grantActor(a.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise", "spawn"], allowSubscribe: ["team"], allowPublish: ["team"] });
grantActor(a.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: ["team"], allowPublish: ["team"] });

const seatFile = (name: string, uid: string, what: string) => join(seats, `${name}.${uid}.${what}`);
registry.register({ kind: "connector", name: "repeated", requires: ["node"], buildLaunch: (o) => {
  const uid = String(o.lifecycleUid);
  writeFileSync(seatFile(o.name!, uid, "input"), "");
  return { command: process.execPath, args: [fileURLToPath(new URL("./native-participant-child.mjs", import.meta.url))], env: {
    PATH: process.env.PATH!, HOME: process.env.HOME!, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), COTAL_HOME: home,
    COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name!, COTAL_LIFECYCLE_UID: uid,
    COTAL_OWNER: o.userAuth!.owner, COTAL_ACTOR: o.userAuth!.actor, COTAL_SENTINEL_CREDS: o.userAuth!.sentinelCredsPath,
    COTAL_BEARER_CMD: JSON.stringify(o.userAuth!.bearerCmd), COTAL_NATIVE_SINK: seatFile(o.name!, uid, "input"), COTAL_NATIVE_READY: seatFile(o.name!, uid, "ready"),
  } };
} } as import("@cotal-ai/core").Connector);

let service: Awaited<ReturnType<typeof startAuthService>> | undefined, delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let control: Managed | undefined, manager: Managed | undefined;
const connections: Awaited<ReturnType<typeof connect>>[] = [];
try {
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: a.space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
  const exchangeUrl = service.publicUrl!;
  const post = async (path: string, body: object) => {
    const response = await fetch(`${exchangeUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: await jwt(), ...body }) });
    return { ok: response.ok, status: response.status, body: await response.json() as any };
  };
  /** One request to the real host. An enrollment's refusal gets its code from the status, as in the shipped client. */
  const ask = async (request: any) => {
    const { ok, status, body } = await post("/manager-service-authority", { request });
    if (ok) return body;
    const text = `the host refused ${request.kind}: ${body.error}`;
    if (request.kind === ENROLL && status < 500) throw new EpEnvelopeError(status === 409 ? "conflict" : "permission-denied", text, undefined, "not-executed");
    throw new Error(text);
  };
  const ENROLL = "manager-managed-agent-enrollment";
  /** Every enrollment the Manager sent, and the host's answer to it. The next answers are lost while `losing`. */
  const sent: { request: any; answer?: any }[] = [];
  let losing = false;
  const line = async (request: any) => {
    if (request.kind !== ENROLL) return ask(request);
    const entry: (typeof sent)[number] = { request };
    sent.push(entry);
    entry.answer = await ask(request);
    if (losing) throw new Error("the connection to the host broke");
    return entry.answer;
  };
  control = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: controlRoot, exchangeUrl, execution: "none",
    call: (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request }) });
  const boot = () => nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl, execution: "runtime", call: line });
  manager = await boot();
  assert.equal(manager.owner, owner);

  /** The person's calls to the Manager, on a view that the real service issues for it. */
  const caller = async (actor = "cli") => {
    const instanceId = manager!.state.instanceId, issued = await post("/exchange", { actor, view: "manager-caller", managerInstanceId: instanceId });
    assert.ok(issued.ok, issued.body.error);
    const options = standaloneConnectOpts({ bearer: issued.body.token, sentinelCreds: a.sentinelCreds, tls: false });
    const nc = await connect({ servers: fx.servers, ...options });
    connections.push(nc);
    const who = await issuedUserCaller(nc, a.space, String(options.name), { owner, actor, uid: (decodeJwt(issued.body.token) as any).act.lifecycleUid });
    const resolved = await resolveService(nc, a.space, "manager", who, { instanceId });
    return async (command: string, args?: Record<string, unknown>, target?: any): Promise<{ ok: boolean; data?: any; text: string }> => {
      try {
        const { reply } = await invokeCommand(nc, a.space, resolved, command, args, { deadlineMs: 30_000, ...(target ? { target } : {}) });
        return reply.ok ? { ok: true, data: reply.data, text: "" } : { ok: false, text: String(reply.error?.message) };
      } catch (e) { return { ok: false, text: (e as Error).message }; }
    };
  };
  type Call = Awaited<ReturnType<typeof caller>>;
  const start = (call: Call, name: string) => {
    writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: repeated\ncapabilities: []\nsubscribe: []\nallowSubscribe: [team]\nallowPublish: [team]\n---\n`);
    return call("spawn", { name, events: false, cwd: root });
  };
  /** Whether the agent at exactly this lifecycle is a live process that takes input. */
  const answers = async (call: Call, name: string, uid: string) => {
    if (!await until(() => existsSync(seatFile(name, uid, "ready")))) return false;
    const word = `word-${mintLifecycleUid()}`;
    return (await call("input", { text: word, enter: false }, { mode: "owner", owner, actor: name, lifecycleUid: uid })).ok && until(() => readFileSync(seatFile(name, uid, "input"), "utf8").includes(word));
  };
  const row = (name: string) => findManagedActor(a.stateDir, owner, name);
  /** Start the agent and lose the host's answer. Returns the lifecycle that the host gave it. */
  const lose = async (call: Call, name: string) => {
    losing = true;
    const refused = await start(call, name);
    losing = false;
    const uid = sent.at(-1)!.answer?.material.lifecycleUid as string | undefined, origin = row(name)?.originalDelegation?.occurrence;
    check(`control: ${name}: the start is refused and says to repeat it, and the host has enrolled the agent for that start`,
      !refused.ok && /Retry this persona with the same caller to replay it/.test(refused.text) && uid !== undefined && row(name)?.lifecycleUid === uid
      && origin?.kind === "issued-spawn" && origin.subject === sent.at(-1)!.request.spawn.served, { refused, origin });
    return uid ?? "none";
  };

  let call = await caller();
  const plain = await start(call, "plain");
  check("control: an agent starts", plain.ok && await answers(call, "plain", plain.data.uid), plain);

  const uid = await lose(call, "repeated"), before = row("repeated"), first = sent.at(-1)!.request;
  const again = await start(call, "repeated"), second = sent.at(-1)!.request;
  check("the same start again goes on with the agent the host enrolled", again.ok && again.data.uid === uid && await answers(call, "repeated", uid), again);
  check("the Manager sent the same enrollment under the new start", second.requestId === first.requestId && second.target.tokenHash === first.target.tokenHash && second.spawn.served !== first.spawn.served);
  check("the agent's grant is the one of the first start", before !== undefined && JSON.stringify(row("repeated")) === JSON.stringify(before), { before, after: row("repeated") });
  const other = await ask({ ...second, requestId: `enroll${mintLifecycleUid()}`, target: { ...second.target, actor: "another", tokenHash: newActorToken().tokenHash } }).then(() => "enrolled", (e: Error) => e.message);
  check("the new start enrolls no second agent", /taken by another enrollment/.test(other) && row("another") === undefined, other);

  const kept = await lose(call, "restarted");
  await manager.manager.stop({ withAgents: true });
  manager = undefined;
  manager = await boot();
  call = await caller();
  const after = await start(call, "restarted");
  check("it also goes on when the Manager restarted in between", after.ok && after.data.uid === kept && await answers(call, "restarted", kept), after);

  const launcher = await caller("launcher");
  const abandoned = await lose(launcher, "stranded");
  await connections.at(-1)!.close();
  const sentBefore = sent.length;
  const blocked = await start(call, "stranded");
  check("another caller cannot take over an unanswered start", !blocked.ok && /earlier enrollment with different launch authority/.test(blocked.text)
    && sent.length === sentBefore && row("stranded")?.lifecycleUid === abandoned, blocked.text);
  // Named Stop resolves the target through inspect before sending despawn.
  const info = await call("inspect", { name: "stranded" });
  check("the owner can resolve the earlier attempt for Stop after its caller leaves", info.ok && info.data?.lifecycleUid === abandoned, info.text);
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  for (const nc of connections) await nc.close().catch(() => {});
  for (const m of [manager, control]) await m?.manager.stop({ withAgents: true }).catch(() => {});
  try { await service?.close(); } finally { await delivery?.stop(); await fx.close(); idp.closeAllConnections(); await new Promise<void>((r) => idp.close(() => r())); rmSync(home, { recursive: true, force: true }); }
}
finish();
