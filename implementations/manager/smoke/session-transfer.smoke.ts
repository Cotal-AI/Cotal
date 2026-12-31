import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// A saved Claude session moves from one Manager to another through the space's file store (SPEC 13.22): a real
// broker, the shipped auth service, the delivery service with its default file store, and two registered Managers of
// one person. The sessions are made up. The connector's own reads and checks run; a fork starts a small program in
// place of Claude, which hashes the file it was handed.
//
//  - the whole way: list, open, send, take, start; the bytes that start are the bytes that were saved;
//  - a request that differs from the host's record in one of its four values stores nothing;
//  - the names: what the host gives them, what it tells a host platform about them, that nobody else gets one, and
//    that they are gone at the end, also when their Manager is;
//  - an end, a stopped Manager and a wrong file leave no chat that can start, no copy and no name;
//  - whichever way a transfer ends, the file service holds none of its bytes after its next clean-up;
//  - no log carries a line, a title or a folder of the session.
//
// Run: pnpm smoke:manager-session-transfer   (needs nats-server on PATH; TRANSFER_BYTES sets the large session's size)
const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
const { createServer } = await import("node:http");
const { createRequire } = await import("node:module");
const { createHash, randomBytes, randomUUID } = await import("node:crypto");
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const { mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, permissionsFor,
  ARTIFACTS_ENDPOINT, mintConnectionEvictorCreds, mintMembershipObserverCreds, sessionTransferActor } = core;
const { connect } = await import("@nats-io/transport-node");
const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject, loadActorLedger, ledgerRowFilename, managedActorLedgerDir, VERIFY_ENROLLMENT_PATH } = auth as any;
const { DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey } = await import("@cotal-ai/workspace");
const { startDeliveryService } = await import("../../delivery/dist/index.js");
const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
const { nativeRemoteManager } = await import("./_native-remote-manager.js");
const { remoteManagerClient } = await import("../dist/index.js");
const { emitSentinel } = await import("@cotal-ai/smoke-kit");
await import("@cotal-ai/connector-claude-code");
await import("../../runtime/dist/index.js");
// A Manager runs as the `cotal` binary: a spawn re-runs this process's entry for the seat's bearer.
process.argv[1] = new URL("../../../bin/cotal.ts", import.meta.url).pathname;

const LARGE = Number(process.env.TRANSFER_BYTES ?? 6 * 1024 * 1024);
let passed = 0, failed = 0;
const cell = (name: string, ok: unknown, seen?: unknown) => {
  if (ok) { passed++; console.log(`PASS ${name}`); return; }
  failed++; console.log(`FAIL ${name}${seen === undefined ? "" : ` - ${JSON.stringify(seen)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => Promise<boolean> | boolean, tries = 300) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await wait(100); } return false; };
const logged: string[] = [];
const say = console.error;
console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); if (process.env.TRANSFER_LOG) say(...parts); };

const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(pair.publicKey), kid: "transfer-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => { if (q.url !== "/api/auth/jwks") { s.writeHead(404); s.end(); return; } s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const jwt = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime("30m").sign(pair.privateKey);
const fx = await startHostedAuthFixture("transfer-probe", 1, { fullResolver: true }); const a = fx.accounts[0]!;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
const dir = realpathSync(fx.dir), home = join(dir, "home"), there = join(dir, "there-folder"), here = join(dir, "here-folder");
const roots = { target: join(dir, "target"), source: join(dir, "source"), other: join(dir, "other"), control: join(dir, "control") };
for (const d of [home, join(home, ".claude"), there, here, ...Object.values(roots)]) mkdirSync(d, { recursive: true, mode: 0o700 });
process.env.HOME = home;
// The list of saved chats asks Claude Code for its version and reads the chats itself, so a program that answers
// that one question is enough here.
const bin = join(dir, "bin"); mkdirSync(bin, { mode: 0o700 });
writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '2.1.332 (Claude Code)'\n", { mode: 0o700 });
process.env.PATH = `${bin}:${process.env.PATH}`;

// ---- the made-up sessions, in the folder where Claude keeps them --------------------------------------------------
const PHRASE = "a made-up line about the zebra crossing", TITLE = "Zebra crossing plans";
const project = join(home, ".claude", "projects", there.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(project, { recursive: true, mode: 0o700 });
const saveSession = (bytes: number): { id: string; path: string; sha256: string; size: number } => {
  const id = randomUUID(), path = join(project, `${id}.jsonl`), fd = openSync(path, "wx", 0o600), hash = createHash("sha256");
  let size = 0;
  const line = (row: object) => { const text = Buffer.from(`${JSON.stringify(row)}\n`); writeSync(fd, text); hash.update(text); size += text.byteLength; };
  line({ type: "summary", summary: TITLE, leafUuid: randomUUID() });
  line({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId: id });
  let parentUuid: string | null = null;
  do {
    const uuid = randomUUID();
    line({ type: "user", uuid, parentUuid, sessionId: id, cwd: there, permissionMode: "bypassPermissions", timestamp: new Date().toISOString(), message: { role: "user", content: `${PHRASE} ${randomBytes(parentUuid === null ? 100 : Math.min(300_000, Math.max(50, bytes / 40))).toString("hex")}` } });
    parentUuid = uuid;
  } while (size < bytes);
  closeSync(fd);
  return { id, path, sha256: hash.digest("hex"), size };
};
const shaOf = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const large = saveSession(LARGE);

// ---- the connector: Claude's own reads, and a launch that hashes the file it was handed ----------------------------
const claude = registry.resolve<import("@cotal-ai/core").Connector>("connector", "claude");
type Launched = { resume?: string; cwd?: string; recordedCwd?: string; store?: string; sha256?: string; size?: number; mode: unknown };
const launches: Launched[] = [];
const stoppedRestarts: { id?: string; revision?: string }[] = [];
const ready = join(dir, "ready"), sink = join(dir, "sink"); writeFileSync(sink, "");
/** Holds the connector where a cell wants to interrupt a transfer: before the source copies, or before the target has
 *  checked the file it received. */
const holds: { copy?: () => Promise<void>; check?: () => Promise<void> } = {};
const sessions: NonNullable<import("@cotal-ai/core").Connector["sessions"]> = {
  ...claude.sessions!,
  stoppedRevision: async opts => {
    const listed = await claude.sessions!.list({ ...opts, resolvedBinaries: { claude: join(bin, "claude") } });
    return listed.supported && listed.store === opts.store ? listed.sessions.find(row => row.id === opts.id)?.revision : undefined;
  },
  exportFile: async (o) => { await holds.copy?.(); return claude.sessions!.exportFile!(o); },
  readReceived: async (f) => { await holds.check?.(); return claude.sessions!.readReceived!(f); },
};
const probe: import("@cotal-ai/core").Connector = {
  kind: "connector", name: "claude-files", requires: ["node", "claude"], supportsSnapshotFork: true, supportsFileSnapshotFork: true, sessions,
  seatModes: () => [{ id: "interactive", label: "Interactive" }, { id: "structured", label: "Structured" }],
  buildLaunch: (o) => {
    if (!o.validateOnly && o.name === "stop_restart") stoppedRestarts.push({ id: o.resume, revision: o.resumeSource?.revision });
    const file = o.resumeSource?.snapshotFile;
    if (!o.validateOnly && file) {
      const hash = createHash("sha256"), piece = Buffer.allocUnsafe(1024 * 1024);
      for (let at = 0; at < file.size;) { const n = readSync(file.fd, piece, 0, Math.min(piece.length, file.size - at), at); if (!n) break; hash.update(piece.subarray(0, n)); at += n; }
      launches.push({ resume: o.resume, cwd: o.cwd, recordedCwd: o.resumeSource?.recordedCwd, store: o.resumeSource?.store, sha256: hash.digest("hex"), size: file.size, mode: o.launchOptions?.["seat-mode"] });
    }
    return { command: process.execPath, args: [resolve("implementations/manager/smoke/native-participant-child.mjs")], env: {
      PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR ?? "/tmp", COTAL_HOME: process.env.COTAL_HOME ?? join(home, ".cotal"),
      COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
      COTAL_OWNER: o.userAuth!.owner, COTAL_ACTOR: o.userAuth!.actor, COTAL_SENTINEL_CREDS: o.userAuth!.sentinelCredsPath,
      COTAL_BEARER_CMD: JSON.stringify(o.userAuth!.bearerCmd), COTAL_NATIVE_SINK: sink, COTAL_NATIVE_READY: ready,
    } };
  },
};
registry.register(probe);
mkdirSync(join(roots.target, ".cotal", "agents"), { recursive: true });
writeFileSync(join(roots.target, ".cotal", "agents", "mover.md"), "---\nname: mover\nagent: claude-files\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
mkdirSync(join(roots.source, ".cotal", "agents"), { recursive: true });
writeFileSync(join(roots.source, ".cotal", "agents", "stop_restart.md"), "---\nname: stop_restart\nagent: claude-files\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");

const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(roots.control, a.space);
const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
const person = (o: string, actor: string, scope: string[]) => grantActor(a.stateDir, { owner: o, actor, lifecycleUid: mintLifecycleUid(), scope, allowSubscribe: [], allowPublish: [] });
person(owner, "launcher", ["spawn", "artifacts", "artifacts-read"]);
person(owner, "nofiles", ["spawn"]);
person(otherOwner, "launcher", ["spawn", "artifacts", "artifacts-read"]);
const token = await jwt("owner"), otherToken = await jwt("other");

type ManagerRun = Awaited<ReturnType<typeof nativeRemoteManager>>;
let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
const managers: ManagerRun[] = [];
const callers: Awaited<ReturnType<typeof connect>>[] = [];
try {
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
  const composition = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
  await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, composition), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, composition), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  // The file service cleans up on a timer of five minutes. A cell runs that same pass when it needs one.
  let cleanUp = (): void => {};
  const every = globalThis.setInterval;
  const startFiles = async () => {
    globalThis.setInterval = ((run: () => void, ms?: number, ...rest: unknown[]) => { if (ms === 5 * 60_000) cleanUp = run; return every(run, ms, ...rest); }) as typeof setInterval;
    try {
      delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, endpoints: [ARTIFACTS_ENDPOINT] });
    } finally { globalThis.setInterval = every; }
    await bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store: a.store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
  };
  await startFiles();

  // Set: the next enrollment goes to the door that a host platform asks before it writes the grant itself, and no further.
  let platform: ((answer: { status: number; body: any }) => void) | undefined;
  const askDoor = async (request: any) => {
    const { url, cap } = service!;
    const response = await fetch(`${url}${VERIFY_ENROLLMENT_PATH}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cap}` }, body: JSON.stringify({ owner, request }) });
    return { status: response.status, body: await response.json() as any };
  };
  const humanCall = (idpToken: string) => async (request: any) => {
    if (platform && request.kind === "manager-managed-agent-enrollment") {
      const answer = platform; platform = undefined;
      answer(await askDoor(request));
      throw new core.EpEnvelopeError("permission-denied", "the host platform writes no grant here", undefined, "not-executed");
    }
    const response = await fetch(`${service!.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) }); const body = await response.json() as any; if (!response.ok) throw new core.EpEnvelopeError(response.status === 403 ? "permission-denied" : "unavailable", `authority refused ${request.kind}: ${body.error}`, undefined, "not-executed"); return body;
  };
  const start = async (root: string, idpToken = token): Promise<ManagerRun> => {
    const run = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service!.publicUrl!, execution: "runtime", call: humanCall(idpToken) });
    managers.push(run);
    return run;
  };
  managers.push(await nativeRemoteManager({ space: a.space, servers: fx.servers, root: roots.control, exchangeUrl: service!.publicUrl!, execution: "none",
    call: (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request }) }));
  let target = await start(roots.target);
  const source = await start(roots.source), other = await start(roots.other, otherToken);
  const targetId = target.state.instanceId, sourceId = source.state.instanceId, otherId = other.state.instanceId;

  // ---- who holds the two commands ----
  const rows = (scope: string[], ledgerKind?: string) => {
    const uid = mintLifecycleUid();
    const perms = permissionsFor("manager-caller", a.space, { owner, actor: "census", connId: "transferconn0000000", lifecycleUid: uid, ...(ledgerKind ? { readerId: "transferreader00000" } : {}) } as never,
      { capabilities: scope, lifecycleUid: uid, managerInstanceId: targetId, ...(ledgerKind ? { ledgerKind } : {}) } as never) as { pub?: { allow?: string[] } };
    return (perms.pub?.allow ?? []).filter((row) => /\.chat-(receive|send)\./.test(row));
  };
  const mine = rows(["spawn"], "interactive");
  cell("mint: a person who may spawn holds both commands on one instance, and no agent and no static or admin view does",
    mine.length === 2 && mine.every((row) => row.includes(`.ep.inst.manager.${targetId}.`)) &&
    [rows(["run"], "interactive"), rows(["spawn"], "managed-agent"), rows(["spawn"]), rows(["spawn", "admin"])].every((r) => r.length === 0), mine);

  // ---- the wire ----
  const open = async (actor: string, instanceId: string, idpToken = token, callerOwner = owner) => {
    const response = await fetch(`${service!.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor, view: "manager-caller", managerInstanceId: instanceId }) });
    const body = await response.json() as any;
    assert.equal(response.status, 200, `exchange ${actor}: ${body.error}`);
    const options = standaloneConnectOpts({ bearer: body.token, sentinelCreds: a.sentinelCreds, tls: false });
    const nc = await connect({ servers: fx.servers, ...options }); callers.push(nc);
    const issued = await issuedUserCaller(nc, a.space, String(options.name), { owner: callerOwner, actor, uid: (decodeJwt(body.token) as any).act.lifecycleUid });
    return { nc, until: (decodeJwt(body.token) as { exp: number }).exp, service: await resolveService(nc, a.space, "manager", issued, { instanceId }) };
  };
  type Outcome = { ok: true; data: any } | { ok: false; code: string; outcome?: string; message: string; details?: any };
  const call = async (c: Awaited<ReturnType<typeof open>>, command: string, args: Record<string, unknown>): Promise<Outcome> => {
    try {
      const { reply } = await invokeCommand(c.nc, a.space, c.service, command, args, { deadlineMs: 30_000 });
      return reply.ok ? { ok: true, data: reply.data } : { ok: false, code: String(reply.error?.code), outcome: (reply.error as any)?.outcome, message: String(reply.error?.message), details: reply.error?.details };
    } catch (e) { return { ok: false, code: (e as any).code ?? "thrown", outcome: (e as any).outcome, message: (e as Error).message }; }
  };
  const refused = (o: Outcome | undefined, code: string): boolean => o !== undefined && !o.ok && o.code === code && o.outcome === "not-executed";
  let atTarget = await open("launcher", targetId);
  const atSource = await open("launcher", sourceId), atOther = await open("launcher", otherId, otherToken, otherOwner);
  const list = async (c = atSource) => { const r = await call(c, "harness-sessions", { agent: "claude-files", cwd: there }); return r.ok ? r.data.sessions.items as { handle: string; title: string }[] : assert.fail(JSON.stringify(r)); };
  const names = () => (loadActorLedger(a.stateDir) as { actor: string; scope: string[]; allowSubscribe: string[]; allowPublish: string[]; kind: string; lifecycleUid: string }[]).filter((row) => row.actor.startsWith("transfer_"));
  const stage = () => { const folder = join(home, core.LOCAL_FORK_FILE_DIR); return existsSync(folder) ? readdirSync(folder) : []; };
  const records = (root: string) => { const folder = join(root, ".cotal", "seat-records", a.space); return existsSync(folder) ? readdirSync(folder).filter((f) => f.endsWith(".retirement")) : []; };
  // The file service's own login for its clean-up: it may ask what the object stream holds. A refusal ends the suite.
  const files = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, newIdentity(), "artifact-sweeper"), tls: false }) }); callers.push(files);
  const objects = await (await import("@nats-io/jetstream")).jetstreamManager(files);
  const inStore = async () => { const { state: { bytes, subjects } } = await objects.streams.info(core.objectStoreStream(core.artifactBucket(a.space)), { subjects_filter: ">" }); return { bytes, names: Object.keys(subjects ?? {}) }; };
  const stored = async (): Promise<number> => (await inStore()).bytes;
  /** What the next clean-ups leave: nothing, or what the cell on the parts of a cut upload found. */
  let kept = 0;
  const emptied = () => until(async () => { cleanUp(); return await stored() === kept; });
  const listed = await list();
  cell("list: no line, id or folder of the chat, and no size that an older reader would refuse", listed.length === 1 && Object.keys(listed[0]!).sort().join() === "handle,state,title,updatedAt" && ![PHRASE, TITLE, large.id, there].some((s) => JSON.stringify(listed).includes(s)), listed);
  const measure = (handle: string, c = atSource) => call(c, "chat-send", { handle, measure: true });
  const measured = await measure(listed[0]!.handle), again2 = await measure(listed[0]!.handle), otherSize = await measure(listed[0]!.handle, await open("nofiles", sourceId));
  cell("measure: the source says how large the chat is, twice for one handle, and to nobody else", measured.ok && again2.ok && JSON.stringify(measured.data) === JSON.stringify({ size: large.size }) && again2.data.size === large.size && refused(otherSize, "failed-precondition"), { measured, again2, otherSize });
  const ask = { agent: "claude-files", cwd: here, size: large.size, source: { instanceId: sourceId } };
  const state = async (c: typeof atTarget, command: string, transfer: string) => { const r = await call(c, command, { transfer }); return r.ok ? r.data : r; };

  // ---- the whole way ----
  const empty = await stored();
  const opened = await call(atTarget, "chat-receive", ask);
  assert.ok(opened.ok, JSON.stringify(opened));
  const { transfer, receiver } = opened.data;
  cell("open: the answer names the transfer, its end within 2 hours, and the receiver", opened.data.state === "open" && /^[0-9a-f]{32}$/.test(transfer) && receiver.actor === sessionTransferActor(transfer, "in") &&
    Date.parse(opened.data.expiresAt) > Date.now() && Date.parse(opened.data.expiresAt) < Date.now() + core.SESSION_TRANSFER_MAX_MS, opened);
  const inRow = names();
  cell("open: the host gives the target's name one capability, no channel, and no place in the roster",
    inRow.length === 1 && inRow[0]!.lifecycleUid === receiver.lifecycleUid && inRow[0]!.kind === "managed-agent" && JSON.stringify([inRow[0]!.scope, inRow[0]!.allowSubscribe, inRow[0]!.allowPublish]) === '[["artifacts-read"],[],[]]' &&
    !(target.manager as any).ep.getRoster().some((p: any) => p.card.name.startsWith("transfer_")), inRow);

  const nativeListing = await sessions.list({ cwd: there, resolvedBinaries: { claude: join(bin, "claude") } });
  assert.ok(nativeListing.supported);
  const record = nativeListing.sessions.find(row => row.id === large.id);
  assert.ok(record);
  const stoppedOffer = await source.manager["seatLaunch"].harnessSessions.offerStopped(atSource.service.caller, "claude-files", there,
    { sessionId: large.id, store: nativeListing.store });
  assert.ok(stoppedOffer);
  const stopArgs = { handle: stoppedOffer.handle, transfer, target: { instanceId: targetId }, receiver };
  const stoppedRefusal = await call(atSource, "chat-send", stopArgs);
  cell("send: Stop's handle is refused before any transfer credential or new stored bytes", refused(stoppedRefusal, "failed-precondition") &&
    !stoppedRefusal.ok && stoppedRefusal.message === "this chat belongs to an agent that was just stopped; start it here, or list the saved chats and send it from that list" &&
    await stored() === empty && names().length === inRow.length, stoppedRefusal);
  const restarted = await call(atSource, "spawn", { name: "stop_restart", cwd: there, resume: stoppedOffer.handle });
  cell("start: the same Stop-issued handle still launches its saved chat on the source", restarted.ok && stoppedRestarts.length === 1 &&
    stoppedRestarts[0]!.id === large.id && stoppedRestarts[0]!.revision === record.revision, { restarted, stoppedRestarts });
  const busy = await call(atTarget, "chat-receive", ask);
  cell("open: a second transfer to this computer is refused and names the caller's own", refused(busy, "resource-exhausted") && !busy.ok && busy.details?.[0]?.transfer === transfer, busy);

  // One request for each of the four values, all before the one that is right.
  const foreign = await call(atOther, "chat-receive", { ...ask, source: { instanceId: otherId } });
  assert.ok(foreign.ok, JSON.stringify(foreign));
  const send = async (over: Record<string, unknown>) => call(atSource, "chat-send", { handle: (await list())[0]!.handle, transfer, target: { instanceId: targetId }, receiver, ...over });
  for (const [what, over] of [
    ["lifecycle of the receiver", { receiver: { ...receiver, lifecycleUid: mintLifecycleUid() } }],
    ["Manager of the target", { target: { instanceId: otherId } }],
    ["transfer", { transfer: randomBytes(16).toString("hex") }],
    ["owner", { transfer: foreign.data.transfer, receiver: foreign.data.receiver, target: { instanceId: otherId } }],
  ] as const) {
    const r = await send(over);
    if (what === "lifecycle of the receiver") {
      const soon = await send({});
      cell("receiver: while the name of a refused request is being retired, the same transfer is refused and says to ask again", refused(soon, "unavailable") && !soon.ok && /ask again/.test(soon.message), soon);
    }
    await until(() => records(roots.source).length === 0, 600);
    cell(`receiver: a request with another ${what} than the host recorded is refused and stores nothing`, refused(r, "permission-denied") && await stored() === empty, r);
  }
  await call(atOther, "chat-receive", { transfer: foreign.data.transfer, end: true });
  const nofiles = await open("nofiles", targetId);
  const without = await call(nofiles, "chat-receive", ask);
  cell("names: a person without the file permission gets none", !without.ok && names().filter((n) => n.actor.endsWith("_in")).length === 1, without);

  const [row] = await list();
  const sending = await call(atSource, "chat-send", { handle: row!.handle, transfer, target: { instanceId: targetId }, receiver });
  cell("send: the source starts at once", sending.ok && ["sending", "sent"].includes(sending.data.state), sending);
  const again = await call(atSource, "chat-send", { handle: row!.handle, transfer, target: { instanceId: targetId }, receiver });
  cell("send: the same request again answers how it stands and sends nothing twice", again.ok && again.data.transfer === transfer, again);
  let sent: any;
  await until(async () => (sent = await state(atSource, "chat-send", transfer)).state !== "sending", 3000);
  cell("send: the file has the session's size and digest, and the store holds its bytes", sent.state === "sent" && sent.size === large.size && sent.file.digest === `sha256:${large.sha256}` && await stored() >= large.size, { sent, stored: await stored() });
  const takes = await call(atTarget, "chat-receive", { transfer, file: sent.file });
  cell("take: the target starts to fetch", takes.ok && ["receiving", "ready"].includes(takes.data.state), takes);
  let got: any;
  await until(async () => (got = await state(atTarget, "chat-receive", transfer)).state !== "receiving", 3000);
  cell("take: the received chat is ready under a handle", got.state === "ready" && /^ncs1_/.test(got.handle), got);
  cell("take: the received copy has no name on the disk", stage().length === 0, stage());
  const same = await state(atTarget, "chat-receive", transfer);
  cell("take: asking again gives the same handle while it resolves", same.handle === got.handle, same);
  const elsewhere = await call(atTarget, "spawn", { name: "mover", cwd: there, resume: got.handle });
  cell("start: the handle starts no agent in another folder", !elsewhere.ok && launches.length === 0, elsewhere);
  const fork = await call(atTarget, "spawn", { name: "mover", cwd: here, resume: got.handle, launchOptions: { "seat-mode": "interactive" } });
  cell("start: a spawn with the handle starts one agent from the bytes that were saved, in the target's folder",
    fork.ok && launches.length === 1 && launches[0]!.sha256 === large.sha256 && launches[0]!.size === large.size && launches[0]!.cwd === here && launches[0]!.recordedCwd === there && launches[0]!.resume === large.id && launches[0]!.mode === "interactive", { fork, launches });
  cell("start: the saved session of the source is unchanged", shaOf(large.path) === large.sha256);
  const twice = await call(atTarget, "spawn", { name: "mover", cwd: here, resume: got.handle });
  const over = await state(atTarget, "chat-receive", transfer);
  cell("start: the transfer is over and its handle starts nothing more", !twice.ok && launches.length === 1 && over.state === "ended" && over.handle === undefined, { twice, over });
  await call(atSource, "chat-send", { transfer, end: true });
  cell("end: both names are gone from the host, and nothing is left to retire", await until(() => names().length === 0 && records(roots.target).length === 0 && records(roots.source).length === 0, 600), { names: names(), t: records(roots.target), s: records(roots.source) });

  // ---- nobody else gets such a name ----
  const { enrollManagedAgent } = target.remote;
  const asAgent = await enrollManagedAgent!({ target: { actor: sessionTransferActor("0".repeat(32), "in"), tokenHash: "0".repeat(64), capabilities: [] } }).then(() => "given", (e: Error) => e.message);
  let asPerson = "given";
  try { person(owner, sessionTransferActor("1".repeat(32), "out"), ["spawn"]); } catch (e) { asPerson = (e as Error).message; }
  cell("names: neither an agent's enrollment nor a person's grant takes one", /session transfer/.test(asAgent) && /session transfer/.test(asPerson) && names().length === 0, { asAgent, asPerson });

  // ---- a file that is not the one that was announced ----
  const small = saveSession(2000);
  const through = async (size: number, change: (file: { digest: string; ref: string }) => { digest: string; ref: string } = (f) => f) => {
    const begun = await call(atTarget, "chat-receive", { ...ask, size });
    assert.ok(begun.ok, JSON.stringify(begun));
    const id = begun.data.transfer as string;
    let out = await call(atSource, "chat-send", { handle: (await list())[0]!.handle, transfer: id, target: { instanceId: targetId }, receiver: begun.data.receiver }) as any;
    assert.ok(out.ok, JSON.stringify(out));
    await until(async () => (out = await state(atSource, "chat-send", id)).state !== "sending");
    const first = await call(atTarget, "chat-receive", { transfer: id, file: change(out.file) });
    let end: any = first;
    await until(async () => (end = await state(atTarget, "chat-receive", id)).state !== "receiving");
    return { id, end, out };
  };
  const wrongSize = await through(small.size + 1);
  cell("wrong size: the transfer ends with that reason and gives no handle", wrongSize.end.state === "ended" && /size/.test(wrongSize.end.reason) && wrongSize.end.handle === undefined, wrongSize);
  await call(atSource, "chat-send", { transfer: wrongSize.id, end: true });
  const wrongRef = await through(small.size, (f) => ({ ...f, ref: "f".repeat(32) }));
  cell("wrong share: the transfer ends and gives no handle", wrongRef.end.state === "ended" && wrongRef.end.handle === undefined, wrongRef);
  await call(atSource, "chat-send", { transfer: wrongRef.id, end: true });

  // ---- interrupted ----
  const given = await through(small.size);
  cell("ended by the person: a chat that is ready can't start any more", given.end.state === "ready" && await call(atTarget, "chat-receive", { transfer: given.id, end: true }).then((r) => r.ok && r.data.state === "ended") &&
    !(await call(atTarget, "spawn", { name: "mover", cwd: here, resume: given.end.handle })).ok && launches.length === 1, given);
  await call(atSource, "chat-send", { transfer: given.id, end: true });
  const left = await call(atTarget, "chat-receive", { ...ask, size: small.size });
  assert.ok(left.ok, JSON.stringify(left));
  await target.manager.stop();
  cell("a stopped Manager: its name is written down to retire, and no secret is", records(roots.target).length === 1 && !/token|cred|seed/i.test(readFileSync(join(roots.target, ".cotal", "seat-records", a.space, records(roots.target)[0]!), "utf8")), records(roots.target));
  target = await start(roots.target);
  atTarget = await open("launcher", targetId);
  const forgotten = await call(atTarget, "chat-receive", { transfer: left.data.transfer });
  cell("a restarted Manager: it retires the name, knows the transfer no more and takes a new one", refused(forgotten, "not-found") && await until(() => !names().some((n) => n.lifecycleUid === left.data.receiver.lifecycleUid) && records(roots.target).length === 0, 600), { forgotten, names: names(), records: records(roots.target) });

  /** A place to stop at: `reached` resolves when the connector comes there, and it waits for `go`. */
  const stopAt = (where: "copy" | "check") => {
    let reach = (): void => {}, go = (): void => {};
    const reached = new Promise<void>((r) => { reach = r; }), gone = new Promise<void>((r) => { go = r; });
    holds[where] = async () => { holds[where] = undefined; reach(); await gone; };
    return { reached, go };
  };
  const quiet = () => until(() => names().length === 0 && records(roots.target).length === 0 && records(roots.source).length === 0, 600);
  const begin = async (size: number) => {
    const begun = await call(atTarget, "chat-receive", { ...ask, size });
    assert.ok(begun.ok, JSON.stringify(begun));
    return { id: begun.data.transfer as string, start: async () => call(atSource, "chat-send", { handle: (await list())[0]!.handle, transfer: begun.data.transfer, target: { instanceId: targetId }, receiver: begun.data.receiver }) };
  };
  // ---- a host platform that writes the grant itself ----
  const told = async (ask: () => Promise<unknown>) => {
    const answer = new Promise<{ status: number; body: any }>((r) => { platform = r; });
    const asked = await ask();
    platform = undefined;
    return { asked: asked as Outcome, answer: await Promise.race([answer, wait(1000).then(() => undefined)]) };
  };
  const doorIn = await told(() => call(atTarget, "chat-receive", { ...ask, size: small.size }));
  cell("a host platform: for the target's name the host answers that it may be written, and names no receiver", !doorIn.asked.ok && doorIn.answer?.status === 200 && doorIn.answer.body.authorized === true && /^transfer_[0-9a-f]{32}_in$/.test(doorIn.answer.body.actor) && !("receiver" in doorIn.answer.body), doorIn);
  await quiet();
  const waits = await call(atTarget, "chat-receive", { ...ask, size: small.size });
  assert.ok(waits.ok, JSON.stringify(waits));
  const doorOut = await told(async () => call(atSource, "chat-send", { handle: (await list())[0]!.handle, transfer: waits.data.transfer, target: { instanceId: targetId }, receiver: waits.data.receiver }));
  const row2 = names().find((n) => n.actor === waits.data.receiver.actor);
  cell("a host platform: for the source's name the host answers the receiver that it recorded", doorOut.answer?.status === 200 && doorOut.answer.body.actor === sessionTransferActor(waits.data.transfer, "out") && row2 !== undefined &&
    JSON.stringify(Object.entries(doorOut.answer.body.receiver).sort()) === JSON.stringify(Object.entries({ transfer: waits.data.transfer, owner, instanceId: targetId, lifecycleUid: row2.lifecycleUid }).sort()), doorOut);
  await call(atSource, "chat-send", { transfer: waits.data.transfer, end: true });
  await call(atTarget, "chat-receive", { transfer: waits.data.transfer, end: true });
  await quiet();

  // ---- a Manager that does not come back ----
  const alone = await call(atTarget, "chat-receive", { ...ask, size: small.size });
  assert.ok(alone.ok, JSON.stringify(alone));
  await target.manager.stop();
  const file = join(managedActorLedgerDir(a.stateDir), ledgerRowFilename(owner, alone.data.receiver.actor));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), grantedAt: new Date(Date.now() - core.SESSION_TRANSFER_MAX_MS).toISOString() }), { mode: 0o600 });
  const swept = await until(() => names().length === 0, 1500);
  target = await start(roots.target);
  atTarget = await open("launcher", targetId);
  cell("a Manager that is gone when the time is over: the host retires the name itself, and the Manager finds nothing left to do when it returns", swept && await quiet(), { swept, names: names(), records: records(roots.target) });

  const giveUp = async (id: string) => { await call(atSource, "chat-send", { transfer: id, end: true }); await call(atTarget, "chat-receive", { transfer: id, end: true }); };

  const clean = await emptied(), copying = stopAt("copy"), cut = await begin(small.size);
  assert.ok((await cut.start()).ok);
  await copying.reached;
  const over1 = await call(atSource, "chat-send", { transfer: cut.id, end: true });
  copying.go();
  await giveUp(cut.id);
  cell("interrupted at the source: a transfer that is ended while the chat is copied stores nothing and leaves no name", clean && over1.ok && over1.data.state === "ended" && await quiet() && await stored() === 0 && stage().length === 0, { clean, over1, names: names(), stored: await stored() });

  const checking = stopAt("check"), torn = await begin(small.size);
  assert.ok((await torn.start()).ok);
  let tornFile: any;
  await until(async () => (tornFile = await state(atSource, "chat-send", torn.id)).state !== "sending");
  assert.ok((await call(atTarget, "chat-receive", { transfer: torn.id, file: tornFile.file })).ok);
  await checking.reached;
  const stopping = target.manager.stop();
  checking.go();
  await stopping;
  target = await start(roots.target);
  atTarget = await open("launcher", targetId);
  const unknown = await call(atTarget, "chat-receive", { transfer: torn.id });
  cell("interrupted at the target: a Manager that stops with a received chat it has not checked offers it to nobody afterwards and leaves no copy", refused(unknown, "not-found") && stage().length === 0 && launches.length === 1, unknown);
  await call(atSource, "chat-send", { transfer: torn.id, end: true });
  cell("interrupted at the target: both names are retired after the restart", await quiet(), { names: names(), t: records(roots.target), s: records(roots.source) });

  if (LARGE >= 64 * 1024 * 1024) {
    // Bytes on their way: only a chat of this size is long enough under way to be cut in the middle.
    const again = saveSession(LARGE), midway = async (c: typeof atTarget, command: string, id: string, at: "sent" | "received") => {
      let seen: any;
      await until(async () => (seen = await state(c, command, id))[at] > again.size / 10 || !["sending", "receiving"].includes(seen.state), 3000);
      return seen;
    };
    const up = await begin(again.size);
    assert.ok((await up.start()).ok);
    const half = await midway(atSource, "chat-send", up.id, "sent");
    const ended = await call(atSource, "chat-send", { transfer: up.id, end: true });
    await giveUp(up.id);
    cell("cut while the bytes go up: the source stops and no file is there to take", half.state === "sending" && half.sent < again.size && ended.ok && ended.data.state === "ended" && ended.data.file === undefined && await quiet(), { half, ended });
    const down = await begin(again.size);
    assert.ok((await down.start()).ok);
    let whole: any;
    await until(async () => (whole = await state(atSource, "chat-send", down.id)).state !== "sending", 3000);
    assert.ok((await call(atTarget, "chat-receive", { transfer: down.id, file: whole.file })).ok);
    const part = await midway(atTarget, "chat-receive", down.id, "received");
    await target.manager.stop();
    target = await start(roots.target);
    atTarget = await open("launcher", targetId);
    const lost = await call(atTarget, "chat-receive", { transfer: down.id });
    await call(atSource, "chat-send", { transfer: down.id, end: true });
    cell("cut while the bytes come down: the restarted target offers nothing, keeps no copy, and both names go", part.state === "receiving" && part.received < again.size && refused(lost, "not-found") && stage().length === 0 && launches.length === 1 && await quiet() && shaOf(again.path) === again.sha256, { part, lost });
    rmSync(again.path);
  }

  // ---- what stays in the file store ----
  await quiet();
  // The parts of a cut upload over the memory limit stay for an hour (SPEC 13.23), so those of one may be left, and nothing else.
  const part = /\.C\.[0-9a-f]{64}\.([0-9a-f]{32})\.\d+\.\d+$/, mayStay = LARGE > core.ARTIFACT_MAX_BYTES ? 1 : 0;
  let remains: string[] = [];
  const cleared = await until(async () => {
    cleanUp();
    const now = await inStore();
    [kept, remains] = [now.bytes, now.names];
    return remains.every((name) => part.test(name)) && new Set(remains.map((name) => part.exec(name)![1])).size <= mayStay;
  });
  cell("the store: after every way to end above, the next clean-up leaves no byte of a transfer that is over, but the parts of an upload over 256 MiB that was cut", cleared && (mayStay > 0 || kept === 0), { kept, remains: remains.slice(0, 5) });

  const late = stopAt("copy"), unheard = await begin(small.size);
  assert.ok((await unheard.start()).ok);
  await late.reached;
  await call(atTarget, "chat-receive", { transfer: unheard.id, end: true });
  const receiverGone = await until(() => !names().some((n) => n.actor === sessionTransferActor(unheard.id, "in")), 600);
  late.go();
  let refusedSend: any;
  await until(async () => (refusedSend = await state(atSource, "chat-send", unheard.id)).state !== "sending");
  const namesGone = await quiet(), unshared = await stored();
  cell("the store: a chat that was stored after its receiver had ended is shared with nobody, and goes with the next clean-up", receiverGone && refusedSend.state === "ended" && refusedSend.file === undefined && namesGone && unshared > kept && await emptied(),
    { receiverGone, refusedSend, namesGone, unshared, kept, stored: await stored() });

  // Both computers go away with the file shared, so neither side gives the share up. The file service starts again meanwhile.
  const dropped = await begin(small.size);
  assert.ok((await dropped.start()).ok);
  await until(async () => (await state(atSource, "chat-send", dropped.id)).state !== "sending");
  const parted = await state(atSource, "chat-send", dropped.id);
  for (const [run, side] of [[source, "sends"], [target, "receives"]] as const) (run.manager as any).seatLaunch.sessionTransfers[side].get(dropped.id).givenUp = true;
  await source.manager.stop();
  await target.manager.stop();
  const standing = await stored();
  await delivery!.close();
  await startFiles();
  for (const name of names()) {
    const file = join(managedActorLedgerDir(a.stateDir), ledgerRowFilename(owner, name.actor));
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), grantedAt: new Date(Date.now() - core.SESSION_TRANSFER_MAX_MS).toISOString() }), { mode: 0o600 });
  }
  const byHost = await until(() => names().length === 0, 1500);
  cell("the store: a file that was shared when both Managers went away goes with the first clean-up after the host has ended the two names, also when the file service was started again meanwhile",
    parted.state === "sent" && standing > kept && byHost && await emptied(), { parted, standing, kept, byHost, stored: await stored() });
  target = await start(roots.target);
  atTarget = await open("launcher", targetId);

  // ---- the person loses the right to start agents while a transfer runs ----
  const full = (loadActorLedger(a.stateDir) as { owner: string; actor: string; lifecycleUid: string; scope: string[] }[]).find((row) => row.owner === owner && row.actor === "launcher")!;
  const regrant = (scope: string[]) => grantActor(a.stateDir, { owner, actor: "launcher", lifecycleUid: full.lifecycleUid, scope, allowSubscribe: [], allowPublish: [] });
  // The source was stopped above and keeps its own record of a name, so only the target is asked.
  const retired = () => until(() => names().length === 0 && records(roots.target).length === 0, 600);
  const running = await begin(small.size);
  regrant(full.scope.filter((right) => right !== "spawn"));
  const endedLate = await call(atTarget, "chat-receive", { transfer: running.id, end: true });
  cell("a person who may no longer start agents: the transfer that runs can still be ended, and its name goes", endedLate.ok && endedLate.data.state === "ended" && await retired(), { endedLate, names: names(), records: records(roots.target) });
  const signedIn = await open("launcher", targetId).then((c) => call(c, "chat-receive", { ...ask, size: small.size }), (e: Error): Outcome => ({ ok: false, code: "sign-in", message: e.message }));
  cell("a person who may no longer start agents: a new sign-in opens no transfer", !signedIn.ok && names().length === 0, signedIn);
  const further = await call(atTarget, "chat-receive", { ...ask, size: small.size }), seconds = atTarget.until - Math.floor(Date.now() / 1000);
  cell("a person who may no longer start agents: the connection they still hold opens one more, and its sign-in ends within 15 minutes", further.ok && seconds > 0 && seconds <= 900, { further, seconds });
  console.log(`INFO that sign-in ends in ${seconds} seconds`);
  if (further.ok) await call(atTarget, "chat-receive", { transfer: further.data.transfer, end: true });
  assert.ok(await retired());
  regrant(full.scope);
  // The next cell opens one over this sign-in, so the refusal above came from the lost right.
  atTarget = await open("launcher", targetId);

  // ---- the person leaves while a transfer runs ----
  const last = await call(atTarget, "chat-receive", { ...ask, size: small.size });
  assert.ok(last.ok, JSON.stringify(last));
  const { revokeActor } = auth as any;
  const leaving = (target.manager as any).seatLaunch.sessionTransfers.receives.get(last.data.transfer).name;
  const { iat, exp } = decodeJwt(await leaving.signIn.bearer()) as { iat: number; exp: number };
  revokeActor(a.stateDir, owner, "launcher");
  const renewed = await leaving.use(async () => "signed in").catch((e: Error) => e.message);
  cell("a person who left: the host gives their transfer no new sign-in, and the last one ends within 10 minutes", renewed !== "signed in" && /no longer granted|refused/.test(renewed) && exp - iat > 0 && exp - iat <= 600, { renewed, seconds: exp - iat });

  const spoken = logged.filter((l) => l.includes("session transfer"));
  cell("logs: both Managers say who, where and how much, and nothing of the session", spoken.length > 10 && spoken.some((l) => l.includes(String(large.size)) && l.includes(sourceId)) &&
    !logged.some((l) => l.includes(PHRASE) || l.includes(TITLE) || (l.includes("session transfer") && (l.includes(there) || l.includes(here)))), spoken.slice(0, 4));
} catch (error) {
  failed++; console.log(`FAIL fixture: ${(error as Error).stack}`); for (const l of logged.slice(-25)) console.log(`  log: ${l.slice(0, 400)}`);
} finally {
  for (const nc of callers) await nc.close().catch(() => {});
  for (const run of managers.reverse()) await run.manager.stop({ withAgents: true }).catch(() => {});
  await service?.close().catch(() => {});
  await delivery?.close().catch(() => {});
  await fx.close();
  await new Promise<void>((r) => idp.close(() => r()));
}
console.log(`session transfer: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
