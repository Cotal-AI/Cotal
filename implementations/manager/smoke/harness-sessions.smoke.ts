import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// The Manager contract through a real broker, the shipped auth service, the delivery daemon and two
// registered Managers with the pty runtime. A fixture connector keeps two saved sessions in a store
// under the suite's own directory and launches a real user-auth child for a fork.
//
//  - the owner's interactive spawn-scoped view reads `harness-sessions` and its seat modes; the
//    wrong owner, the wrong directory and the wrong instance are refused, and no other view holds it;
//  - a stale, foreign, retaken or changed handle refuses `spawn` before anything is provisioned;
//  - two spawns that name one handle at once launch one seat, and a handle whose 120 seconds end
//    during the Manager's second listing refuses;
//  - a handle names the native store and record revision it was listed from, and refuses when the
//    connector reads another store or the record changed;
//  - no reply carries the connector's rejection text, its `supported: false` reason, a title that
//    shows a native path, or a filesystem diagnostic naming a path the caller did not send;
//  - a cursor is checked before its directory, and a full handle table refuses a new listing
//    rather than dropping a live handle or cursor;
//  - a fresh handle forks: the connector receives the native id, the seat joins, and the source
//    session's bytes are unchanged;
//  - a seat mode the connector does not offer, or one the seat's runtime cannot run, is refused;
//  - revision 58's commands keep their digests except for the revision 60 slot-limit status and
//    preservation input, and a plain `resume` still reaches the connector as
//    the value it names.
const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
const { createServer } = await import("node:http");
const { createServer: createControlServer } = await import("node:net");
const { createRequire } = await import("node:module");
const { createHash } = await import("node:crypto");
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync, symlinkSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const { mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, permissionsFor } = core;
const { connect } = await import("@nats-io/transport-node");
const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject } = auth;
const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
const { bootDeliveryDaemon } = await import("./_boot-delivery.js");
const { nativeRemoteManager } = await import("./_native-remote-manager.js");
const { controlEndpoint } = await import("@cotal-ai/connector-core");
const { serverExchange } = await import("@cotal-ai/core/control-exchange");
const { resumeAgentSchema } = await import("@cotal-ai/workspace");
const { savedChatAtStop } = await import("../src/control-session.js");
const { readSeatRecord } = await import("../src/resume.js");
const { claudeSavedSessionFixture } = await import("./_claude-saved-session-fixture.js");
const { hermesSavedSessionFixture } = await import("./_hermes-saved-session-fixture.js");
const { piSavedSessionFixture } = await import("./_pi-saved-session-fixture.js");
const { remoteManagerClient, managerClusterArtifacts } = await import("../dist/index.js");
const managerClusterDocument = () => managerClusterArtifacts().document;
await import("../../runtime/dist/index.js");
const { emitSentinel } = await import("@cotal-ai/smoke-kit");
// A Manager runs as the `cotal` binary: a spawn that passes admission re-runs this process's entry
// for the seat's bearer (`bearerEntryArgv`), and this suite must never be that entry.
process.argv[1] = new URL("../../../bin/cotal.ts", import.meta.url).pathname;

let passed = 0, failed = 0;
const cell = (name: string, ok: unknown, seen?: unknown) => {
  if (ok) { passed++; console.log(`PASS ${name}`); return; }
  failed++; console.log(`FAIL ${name}${seen === undefined ? "" : ` - ${JSON.stringify(seen)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => Promise<boolean> | boolean, tries = 300) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await wait(100); } return false; };
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(pair.publicKey), kid: "sessions-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => { if (q.url !== "/api/auth/jwks") { s.writeHead(404); s.end(); return; } s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const jwt = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
const fx = await startHostedAuthFixture("sessions-probe", 1); const a = fx.accounts[0]!;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
const root = join(fx.dir, "participant"), controlRoot = join(fx.dir, "control"), otherRoot = join(fx.dir, "other-participant");
const project = join(fx.dir, "project"), elsewhere = join(fx.dir, "elsewhere"), store = join(fx.dir, "native-store");
for (const dir of [join(root, ".cotal", "agents"), controlRoot, join(otherRoot, ".cotal", "agents"), project, elsewhere, store]) mkdirSync(dir, { recursive: true });
const openToAll = join(fx.dir, "open-to-all");
mkdirSync(openToAll);
chmodSync(openToAll, 0o777);
chmodSync(project, 0o755);
const cwd = realpathSync(project);
const claudeFork = "claude_fork", claudeFresh = "claude_fresh";
const hermesFork = "hermes_saved_fork";
const piFork = "pi_saved_fork";
writeFileSync(join(root, ".cotal", "agents", "forker.md"), "---\nname: forker\nagent: sessions-probe\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
writeFileSync(join(root, ".cotal", "agents", "capturer.md"), "---\nname: capturer\nagent: sessions-approved\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
writeFileSync(join(root, ".cotal", "agents", "plainer.md"), "---\nname: plainer\nagent: sessions-plain\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
writeFileSync(join(root, ".cotal", "agents", "saved_stop.md"), "---\nname: saved_stop\nagent: claude\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");

// ---- the fixture harness: a store of saved sessions, and a launch that records what it was given --
type Saved = { id: string; title: string; updatedAt: string; cwd: string; revision: string };
const saved: Saved[] = [
  { id: "native-session-alpha", title: "Refactor the \u0007billing\nmodule", updatedAt: "2026-11-30T10:00:00.000Z", cwd, revision: "rev-1" },
  { id: "native-session-beta", title: "b".repeat(200), updatedAt: "2026-11-30T09:00:00.000Z", cwd, revision: "rev-1" },
  { id: "native-session-elsewhere", title: "Another folder", updatedAt: "2026-11-30T11:00:00.000Z", cwd: realpathSync(elsewhere), revision: "rev-1" },
];
// A directory whose session the harness titled with its own id and its store's path, and a directory
// with a full page of sessions for filling the Manager's handle table.
const leaky = join(fx.dir, "leaky"), bulk = join(fx.dir, "bulk");
for (const dir of [leaky, bulk]) mkdirSync(dir, { recursive: true });
saved.push({ id: "native-session-leaky", title: `Resume native-session-leaky from ${store}`, updatedAt: "2026-11-30T08:00:00.000Z", cwd: realpathSync(leaky), revision: "rev-1" });
for (let i = 0; i < 32; i++) saved.push({ id: `native-session-bulk-${i}`, title: `Bulk ${i}`, updatedAt: "2026-11-30T07:00:00.000Z", cwd: realpathSync(bulk), revision: "rev-1" });
const transcript = (id: string) => join(store, `${id}.jsonl`);
for (const s of saved) writeFileSync(transcript(s.id), `{"type":"user","text":"source of ${s.id}"}\n`);
const sourceHash = sha(transcript("native-session-alpha"));
let lists = 0;
// What the fixture store answers: the store it names, a gate that holds a listing until a cell opens
// it, and a rejection or `supported: false` reason that names a native path.
let storeId = "fixture-store-a", listGate: Promise<void> | undefined, listWaiters = 0, listFailure: string | undefined, listReason: string | undefined;
const holdListings = () => { let open!: () => void; listWaiters = 0; listGate = new Promise<void>((r) => { open = r; }); return () => { listGate = undefined; open(); }; };
const launches: Pick<import("@cotal-ai/core").LaunchOpts, "resume" | "resumeFromHandle" | "resumeSource" | "launchOptions">[] = [];
const ready = join(fx.dir, "ready"), sink = join(fx.dir, "sink"); writeFileSync(sink, "");
const childLaunch = (o: import("@cotal-ai/core").LaunchOpts) => ({ command: process.execPath, args: [resolve("implementations/manager/smoke/native-participant-child.mjs")], env: {
  PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, COTAL_HOME: process.env.COTAL_HOME!,
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
  COTAL_OWNER: o.userAuth!.owner, COTAL_ACTOR: o.userAuth!.actor, COTAL_SENTINEL_CREDS: o.userAuth!.sentinelCredsPath,
  COTAL_BEARER_CMD: JSON.stringify(o.userAuth!.bearerCmd), COTAL_NATIVE_SINK: sink, COTAL_NATIVE_READY: ready,
} });
const stoppedSession = "fixture-stopped-chat";
const stoppedStore = createHash("sha256").update(store).digest("hex");
writeFileSync(transcript(stoppedSession), '{"type":"user","text":"Keep this chat after Stop"}\n');
const retainedRef = "fixture-retained-fork";
const probe: import("@cotal-ai/core").Connector = {
  kind: "connector", name: "sessions-probe", requires: ["node"], supportsResume: true,
  supportsLaunchValidation: true,
  seatModes: () => [{ id: "interactive", label: "Interactive" }, { id: "structured", label: "Structured" }],
  sessions: { list: async ({ cwd: dir }) => {
    lists++;
    if (listGate) { listWaiters++; await listGate; }
    if (listFailure !== undefined) throw new Error(listFailure);
    if (listReason !== undefined) return { supported: false, reason: listReason };
    return { supported: true, store: storeId, sessions: saved.filter((s) => s.cwd === dir).map(({ id, title, updatedAt, revision }) => ({ id, title, updatedAt, revision, state: "saved" as const })) };
  } },
  buildLaunch: (o) => {
    if (o.validateOnly) {
      if (o.resumeFromHandle && o.launchOptions?.resume !== undefined) throw new Error("saved-session fork source cannot be overridden");
      return { command: "", args: [] };
    }
    launches.push({ resume: o.resume, resumeFromHandle: o.resumeFromHandle, resumeSource: o.resumeSource, launchOptions: o.launchOptions });
    // A fork reads its source and writes only its own new session, as `--resume <id> --fork-session` does.
    if (o.resume !== undefined) writeFileSync(join(store, `fork-of-${o.resume}.jsonl`), readFileSync(transcript(o.resume)));
    return { ...childLaunch(o), ...(o.resumeFromHandle ? { resumeRecordSource: retainedRef } : {}) };
  },
};
// A connector without saved sessions or a seat-mode selector, whose launch records a plain resume.
const plain: import("@cotal-ai/core").Connector = { kind: "connector", name: "sessions-plain", requires: ["node"], supportsResume: true,
  buildLaunch: (o) => { launches.push({ resume: o.resume, resumeFromHandle: o.resumeFromHandle, resumeSource: o.resumeSource, launchOptions: o.launchOptions }); return childLaunch(o); } };
// Saved sessions behind a connector that refuses raw ids: one that takes approved sources, and one
// that takes none.
const savedListing = (dir: string) => ({ supported: true as const, store: storeId, sessions: saved.filter((s) => s.cwd === dir).map(({ id, title, updatedAt, revision }) => ({ id, title, updatedAt, revision, state: "saved" as const })) });
// It cannot read its store at launch, so the Manager hands it the captured bytes.
let captureFailure = false;
const captures: { id: string; store: string; revision: string; cwd: string; folderRule: (string | undefined)[] }[] = [];
const approvedLaunches: { resume?: string; snapshot?: string; store?: string; fromHandle?: true }[] = [];
const approvedOnly: import("@cotal-ai/core").Connector = { kind: "connector", name: "sessions-approved", requires: ["node"], supportsSnapshotFork: true,
  sessions: { list: async ({ cwd: dir }) => savedListing(dir), capture: async ({ id, store, revision, cwd: dir, folderWriterGap }) => {
    captures.push({ id, store, revision, cwd: dir, folderRule: [project, openToAll].map((folder) => {
      const fd = openSync(folder, "r");
      try { return folderWriterGap?.(fd); } finally { closeSync(fd); }
    }) });
    if (captureFailure) throw new Error("fixture capture refusal");
    return new TextEncoder().encode(`snapshot of ${id} at ${revision}`);
  } },
  buildLaunch: (o) => {
    approvedLaunches.push({ resume: o.resume, store: o.resumeSource?.store, snapshot: o.resumeSource?.snapshot && new TextDecoder().decode(o.resumeSource.snapshot), fromHandle: o.resumeFromHandle });
    return childLaunch(o);
  } };
const closedOnly: import("@cotal-ai/core").Connector = { kind: "connector", name: "sessions-closed", requires: ["node"],
  sessions: { list: async ({ cwd: dir }) => savedListing(dir) }, buildLaunch: (o) => childLaunch(o) };
const namedSource: import("@cotal-ai/core").Connector = {
  ...approvedOnly, name: "sessions-named", supportsResume: true,
  sessions: { ...approvedOnly.sessions!, async captureResume({ id, cwd: dir, folderWriterGap }) {
    const listing = savedListing(dir);
    const row = listing.sessions.find(s => s.id === id);
    if (!row) throw new Error("missing fixture source in private store");
    const snapshot = await approvedOnly.sessions!.capture!({ id, cwd: dir, folderWriterGap, store: listing.store, revision: row.revision });
    return { cwd: dir, store: listing.store, revision: row.revision, snapshot };
  } },
};
registry.register(probe); registry.register(plain); registry.register(approvedOnly); registry.register(closedOnly); registry.register(namedSource);
// A runtime that runs seats on this host but not as the pty runtime's local child.
let paneSpawns = 0;
registry.register({ kind: "runtime", name: "pane-sim", available: () => true,
  create: () => ({ kind: "pane-sim", streamsTerminal: false, spawn: () => { paneSpawns++; throw new Error("harness-sessions: the pane runtime launches nothing"); } }) } as import("@cotal-ai/core").RuntimeProvider);

const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(controlRoot, a.space);
const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "second", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "runner", lifecycleUid: mintLifecycleUid(), scope: ["run"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner: otherOwner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
const token = await jwt("owner"), otherToken = await jwt("other");

let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let participant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let other: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let control: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let nativeClaude: Awaited<ReturnType<typeof claudeSavedSessionFixture>> | undefined;
let restoreClaudeLaunch: (() => void) | undefined;
let nativeHermes: Awaited<ReturnType<typeof hermesSavedSessionFixture>> | undefined;
let nativePi: Awaited<ReturnType<typeof piSavedSessionFixture>> | undefined;
const callers: Awaited<ReturnType<typeof connect>>[] = [];
try {
  const claudeBin = process.env.COTAL_SMOKE_CLAUDE_SAVED_SESSIONS;
  if (claudeBin) {
    await import("@cotal-ai/connector-claude-code");
    nativeClaude = await claudeSavedSessionFixture(claudeBin, fx.dir, cwd);
    restoreClaudeLaunch = nativeClaude.installHandoffProbe(registry.resolve<import("@cotal-ai/core").Connector>("connector", "claude"));
    writeFileSync(join(root, ".cotal", "agents", `${claudeFork}.md`), `---\nname: ${claudeFork}\nagent: claude\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n`);
  } else {
    console.log("SKIP Claude saved-session owner smoke: COTAL_SMOKE_CLAUDE_SAVED_SESSIONS is unset or empty");
  }
  const hermesUv = process.env.COTAL_SMOKE_HERMES_SAVED_SESSIONS;
  if (hermesUv) {
    await import("../../../extensions/connector-hermes/dist/index.js");
    nativeHermes = await hermesSavedSessionFixture(hermesUv, fx.dir, cwd, realpathSync(elsewhere));
    writeFileSync(join(root, ".cotal", "agents", `${hermesFork}.md`), `---\nname: ${hermesFork}\nagent: hermes\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n`);
  } else console.log("SKIP Hermes saved-session owner smoke: COTAL_SMOKE_HERMES_SAVED_SESSIONS is unset or empty");
  const piBin = process.env.COTAL_SMOKE_PI_SAVED_SESSIONS;
  if (piBin) {
    await import("../../../extensions/pi/dist/index.js");
    nativePi = await piSavedSessionFixture(piBin, fx.dir, cwd, realpathSync(elsewhere));
    writeFileSync(join(root, ".cotal", "agents", `${piFork}.md`), `---\nname: ${piFork}\nagent: pi\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n`);
  } else console.log("SKIP Pi saved-session owner smoke: COTAL_SMOKE_PI_SAVED_SESSIONS is unset or empty");
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: a.space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
  const humanCall = (idpToken: string) => async (request: any) => { const response = await fetch(`${service!.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) }); const body = await response.json() as any; if (!response.ok) throw new Error(`authority refused ${request.kind}: ${body.error}`); return body; };
  const controlCall = (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request });
  control = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  participant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall(token) });
  other = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: otherRoot, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall(otherToken) });
  assert.equal(participant.owner, owner); assert.equal(other.owner, otherOwner);
  const iid = participant.state.instanceId;

  // ---- the mint ----------------------------------------------------------------------------------
  // A ledger kind rides only a mint the auth callout made, which sets the connection's reader id.
  const commands = (profile: "manager-caller" | "agent", scope: string[], ledgerKind?: string) => {
    const uid = mintLifecycleUid();
    const perms = permissionsFor(profile, a.space, { owner, actor: "census", connId: "sessionsconn0000000", lifecycleUid: uid, ...(ledgerKind ? { readerId: "sessionsreader00000" } : {}) } as never,
      (profile === "manager-caller" ? { capabilities: scope, lifecycleUid: uid, managerInstanceId: iid, ...(ledgerKind ? { ledgerKind } : {}) } : { capabilities: scope, lifecycleUid: uid }) as never) as { pub?: { allow?: string[] } };
    return (perms.pub?.allow ?? []).filter((row) => /\.ep\.(one|all|inst)\.manager\./.test(row));
  };
  const sessionRows = (rows: string[]) => rows.filter((row) => row.includes(".harness-sessions."));
  const interactive = sessionRows(commands("manager-caller", ["spawn"], "interactive"));
  cell("mint: an interactive spawn view holds harness-sessions on its one instance only", interactive.length === 1 && interactive[0]!.includes(`.ep.inst.manager.${iid}.harness-sessions.`), interactive);
  for (const [label, rows] of [
    ["an interactive view without spawn", commands("manager-caller", ["run"], "interactive")],
    ["a managed seat's spawn view", commands("manager-caller", ["spawn"], "managed-agent")],
    ["a static spawn view", commands("manager-caller", ["spawn"])],
    ["an admin view", commands("manager-caller", ["spawn", "admin"])],
    ["a standing spawn-capable agent credential", commands("agent", ["spawn", "run", "admin"])],
  ] as const) cell(`mint: ${label} holds no harness-sessions row`, sessionRows(rows as string[]).length === 0, sessionRows(rows as string[]));
  const stopRows = (rows: string[]) => rows.filter((row) => row.includes(".stop-keep-chat."));
  const adminStops = stopRows(commands("manager-caller", ["admin"], "managed-agent"));
  cell("mint: only interactive views get owner-mode Stop; admin gets any-mode Stop",
    stopRows(commands("manager-caller", [], "interactive")).some(row => row.includes(`.inst.manager.${iid}.stop-keep-chat.owner.${owner}.`)) &&
    stopRows(commands("manager-caller", ["spawn"], "managed-agent")).length === 0 &&
    adminStops.length === 1 && adminStops[0]!.includes(".stop-keep-chat.any."));
  const nameRows = (rows: string[]) => rows.filter((row) => row.includes(".agent-session."));
  const ownNames = nameRows(commands("manager-caller", [], "interactive")), adminNames = nameRows(commands("manager-caller", ["admin"], "managed-agent"));
  cell("mint: a person's own sign-in reads the sessions of their agents, admin reads any, and an agent reads none",
    ownNames.length === 1 && ownNames[0]!.includes(`.inst.manager.${iid}.agent-session.owner.${owner}.`) &&
    adminNames.length === 1 && adminNames[0]!.includes(".agent-session.any.") &&
    nameRows([...commands("manager-caller", ["spawn", "run"], "managed-agent"), ...commands("agent", ["spawn", "run"])]).length === 0, { ownNames, adminNames });

  // ---- the wire ------------------------------------------------------------------------------------
  const exchange = async (idpToken: string, actor: string, instanceId: string) => {
    const response = await fetch(`${service!.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor, view: "manager-caller", managerInstanceId: instanceId }) });
    return { status: response.status, body: await response.json() as any };
  };
  const open = async (actor: string, instanceId = iid, idpToken = token, callerOwner = owner) => {
    const ex = await exchange(idpToken, actor, instanceId);
    assert.equal(ex.status, 200, `exchange ${actor}: ${ex.body.error}`);
    const options = standaloneConnectOpts({ bearer: ex.body.token, sentinelCreds: a.sentinelCreds, tls: false });
    const nc = await connect({ servers: fx.servers, ...options }); callers.push(nc);
    const issued = await issuedUserCaller(nc, a.space, String(options.name), { owner: callerOwner, actor, uid: (decodeJwt(ex.body.token) as any).act.lifecycleUid });
    return { nc, issued, instanceId, service: await resolveService(nc, a.space, "manager", issued, { instanceId }) };
  };
  type Outcome = { kind: "answered"; data: any } | { kind: "manager-refused"; code: string; error: any } | { kind: "broker-refused" } | { kind: "error"; message: string };
  const call = async (c: Awaited<ReturnType<typeof open>>, command: string, args?: Record<string, unknown>, deadlineMs = 15000): Promise<Outcome> => {
    try {
      const r = await invokeCommand(c.nc, a.space, c.service, command, args, { deadlineMs });
      return r.reply.ok ? { kind: "answered", data: r.reply.data } : { kind: "manager-refused", code: String(r.reply.error?.code), error: r.reply.error };
    } catch (error) {
      const message = (error as Error).message;
      return /REFUSED BY THE BROKER/.test(message) ? { kind: "broker-refused" } : { kind: "error", message };
    }
  };
  const launcher = await open("launcher"), second = await open("second"), runner = await open("runner");
  const described = launcher.service.commands.get("harness-sessions");
  cell("describe: the pinned Manager serves harness-sessions at revision 83 under manager.sessions.read",
    managerClusterDocument().revision === 83 && described?.capability === "manager.sessions.read" && described?.targeted === false, described);

  const livePin = { actor: "unmanaged", uid: mintLifecycleUid(), runtimeId: "fixture-process" };
  const beforeLive = lists;
  const wrongLive = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, source: livePin });
  cell("owner read: a live pin never falls back to a connector's saved store", wrongLive.kind === "answered" && wrongLive.data.sessions.supported === false && lists === beforeLive, wrongLive);
  const malformedLive = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, source: { ...livePin, owner } });
  cell("owner read: the caller cannot put an owner override in a live source pin", malformedLive.kind !== "answered" && lists === beforeLive, malformedLive.kind);

  const listed = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  const items = listed.kind === "answered" && listed.data.sessions.supported ? listed.data.sessions.items : [];
  cell("owner read: the saved sessions of exactly this directory, newest first, each under an opaque handle",
    items.length === 2 && items.every((i: any) => /^ncs1_[A-Za-z0-9_-]{24,96}$/.test(i.handle) && i.state === "saved") && items[0].updatedAt === "2026-11-30T10:00:00.000Z", listed);
  cell("owner read: no native session id, path or other folder's session reaches the reply",
    listed.kind === "answered" && !/native-session|native-store|Another folder/.test(JSON.stringify(listed.data)), listed);
  cell("owner read: a title is shown as text and cut to 120 characters",
    items[0]?.title === "Refactor the billing module" && [...(items[1]?.title ?? "")].length === 120, items.map((i: any) => i.title));
  cell("owner read: the launch catalog offers interactive then structured",
    listed.kind === "answered" && JSON.stringify(listed.data.modes) === JSON.stringify([{ id: "interactive", label: "Interactive" }, { id: "structured", label: "Structured" }]), listed);
  const paged = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, limit: 1 });
  const nextCursor = paged.kind === "answered" ? paged.data.nextCursor : undefined;
  const mixed = nextCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: nextCursor, source: livePin }) : undefined;
  cell("owner read: a live source cannot consume a saved-store cursor", mixed?.kind === "manager-refused" && mixed.code === "bad-request", mixed);
  const rest = nextCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: nextCursor }) : undefined;
  cell("owner read: a page of one carries a cursor, and the cursor returns the rest once",
    paged.kind === "answered" && paged.data.sessions.items.length === 1 && rest?.kind === "answered" && rest.data.sessions.items.length === 1 && rest.data.nextCursor === undefined, { paged, rest });
  const reused = nextCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: nextCursor }) : undefined;
  cell("owner read: a spent cursor is not-found", reused?.kind === "manager-refused" && reused.code === "not-found", reused);
  const foreignCursor = nextCursor ? await call(second, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: nextCursor }) : undefined;
  cell("owner read: another caller's cursor is not-found", foreignCursor?.kind === "manager-refused" && foreignCursor.code === "not-found", foreignCursor);
  const unsupported = await call(launcher, "harness-sessions", { agent: "sessions-plain", cwd: project });
  cell("owner read: a connector without saved sessions answers supported: false and no modes",
    unsupported.kind === "answered" && unsupported.data.sessions.supported === false && unsupported.data.modes === undefined, unsupported);
  const approvedRead = await call(launcher, "harness-sessions", { agent: "sessions-approved", cwd: project });
  cell("owner read: a connector that takes only approved sources lists its saved sessions under handles",
    approvedRead.kind === "answered" && approvedRead.data.sessions.supported === true && approvedRead.data.sessions.items.length > 0 &&
    approvedRead.data.sessions.items.every((i: any) => /^ncs1_/.test(i.handle)), approvedRead);
  const closedRead = await call(launcher, "harness-sessions", { agent: "sessions-closed", cwd: project });
  cell("owner read: a connector that forks from neither a raw id nor an approved source lists no saved sessions",
    closedRead.kind === "answered" && closedRead.data.sessions.supported === false, closedRead);

  const wrongCwd = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: join(fx.dir, "no-such-dir") });
  cell("wrong cwd: a directory that does not resolve on this host is refused", wrongCwd.kind === "manager-refused" && wrongCwd.code === "failed-precondition", wrongCwd);
  const relative = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: "relative/dir" });
  cell("wrong cwd: a relative directory is refused", relative.kind === "manager-refused" && relative.code === "failed-precondition", relative);
  const otherFolder = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: elsewhere });
  cell("wrong cwd: another directory lists only its own session", otherFolder.kind === "answered" && otherFolder.data.sessions.items.length === 1, otherFolder);
  cell("view: a run-only view is broker-refused", (await call(runner, "harness-sessions", { agent: "sessions-probe", cwd: project })).kind === "broker-refused");
  const wrongInstance = await resolveService(launcher.nc, a.space, "manager", launcher.issued, { instanceId: other.state.instanceId, deadlineMs: 2000 })
    .then(() => "resolved", (e: Error) => /REFUSED BY THE BROKER/.test(e.message) ? "broker-refused" : e.message);
  cell("wrong instance: the owner's view is broker-refused on another Manager", wrongInstance === "broker-refused", wrongInstance);
  const foreignView = await exchange(otherToken, "launcher", iid);
  cell("wrong owner: another owner cannot obtain a view of this Manager", foreignView.status !== 200 && foreignView.body.token === undefined, foreignView);
  const otherLauncher = await open("launcher", other.state.instanceId, otherToken, otherOwner);
  const otherRead = await call(otherLauncher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  const otherItems = otherRead.kind === "answered" && otherRead.data.sessions.supported ? otherRead.data.sessions.items : [];
  cell("wrong owner: the other owner reads its own Manager, under handles of its own", otherItems.length === 2 && !otherItems.some((i: any) => items.some((m: any) => m.handle === i.handle)), otherRead);

  // ---- what a reply never carries ----------------------------------------------------------------
  listFailure = `EACCES: permission denied, open '${transcript("native-session-alpha")}'`;
  const rejected = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  listFailure = undefined;
  cell("private: a listing the connector rejected is unavailable, and its rejection text stays on the host",
    rejected.kind === "manager-refused" && rejected.code === "unavailable" && !/native-session|native-store/.test(JSON.stringify(rejected.error)), rejected);
  listReason = `no session index under ${store}`;
  const declined = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  listReason = undefined;
  cell("private: a connector's supported: false reason stays on the host",
    declined.kind === "answered" && declined.data.sessions.supported === false && !/native-store/.test(JSON.stringify(declined.data)), declined);
  const leakyRead = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: leaky });
  cell("private: a title that shows the session id or the store's path is replaced",
    leakyRead.kind === "answered" && leakyRead.data.sessions.items?.length === 1 && !/native-session|native-store/.test(JSON.stringify(leakyRead.data)), leakyRead);
  // A link the caller names, to a directory this host cannot search: the filesystem's diagnostic
  // names the link's target, a path the caller never sent.
  const lockedTarget = join(fx.dir, "hidden-native-target"), lockedLink = join(fx.dir, "locked-link");
  mkdirSync(lockedTarget); chmodSync(lockedTarget, 0o600); symlinkSync(lockedTarget, lockedLink);
  const locked = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: lockedLink });
  chmodSync(lockedTarget, 0o700);
  cell("private: a directory this host cannot search is refused naming only the path the caller sent",
    (process.getuid?.() === 0 ? locked.kind === "answered" : locked.kind === "manager-refused" && locked.code === "failed-precondition" && JSON.stringify(locked.error).includes("locked-link"))
      && !JSON.stringify(locked).includes("hidden-native-target"), locked);

  // ---- a live cursor -------------------------------------------------------------------------------
  const pagedAgain = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, limit: 1 });
  const liveCursor = pagedAgain.kind === "answered" ? pagedAgain.data.nextCursor : undefined;
  const badDir = liveCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: join(fx.dir, "no-such-dir"), cursor: liveCursor }) : undefined;
  cell("cursor: a live cursor with a directory that does not resolve is not-found", badDir?.kind === "manager-refused" && badDir.code === "not-found", badDir);
  const liveForeign = liveCursor ? await call(second, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: liveCursor }) : undefined;
  cell("cursor: another caller's live cursor is not-found", liveForeign?.kind === "manager-refused" && liveForeign.code === "not-found", liveForeign);
  const stillLive = liveCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: liveCursor }) : undefined;
  cell("cursor: a refused use leaves the cursor its one next page", stillLive?.kind === "answered" && stillLive.data.sessions.items.length === 1, stillLive);

  // ---- handles in spawn ----------------------------------------------------------------------------
  const before = { launches: launches.length, sessions: lists };
  const refusedSpawn = async (label: string, c: Awaited<ReturnType<typeof open>>, args: Record<string, unknown>, reason: RegExp) => {
    const n = launches.length;
    const r = await call(c, "spawn", { name: "forker", cwd: project, events: false, ...args }, 30000);
    cell(label, r.kind === "manager-refused" && r.code === "failed-precondition" && r.error?.outcome === "not-executed" && reason.test(JSON.stringify(r.error)) && launches.length === n, r);
  };
  await refusedSpawn("stale handle: a handle this Manager never issued is refused before provisioning", launcher, { resume: `ncs1_${"A".repeat(32)}` }, /has expired or was not issued by this Manager/);
  await refusedSpawn("foreign handle: another caller's handle is refused before provisioning", second, { resume: items[0]?.handle ?? "ncs1_missing-listing-row-000000000" }, /issued to another caller/);
  await refusedSpawn("foreign handle: another owner's handle on its own Manager is refused here", launcher, { resume: otherItems[0]?.handle }, /has expired or was not issued by this Manager/);
  await refusedSpawn("wrong cwd: a handle listed for another directory is refused before provisioning", launcher, { resume: items[0]?.handle ?? "ncs1_missing-listing-row-000000000", cwd: elsewhere }, /listed for another directory/);
  await refusedSpawn("wrong harness: a handle in a launch of a connector without saved sessions is refused", launcher, { resume: items[0]?.handle ?? "ncs1_missing-listing-row-000000000", config: "plainer" }, /sessions-plain lists no saved sessions/);
  // The second session changes after it was listed, so its handle is stale.
  saved[1]!.updatedAt = "2026-11-30T12:00:00.000Z";
  await refusedSpawn("stale handle: a session written since it was listed is refused before provisioning", launcher, { resume: items[1]?.handle ?? "ncs1_missing-listing-row-000000000" }, /changed or is gone since it was listed/);
  cell("handles: no refused spawn launched anything or listed without revalidating", launches.length === before.launches && lists > before.sessions, { launches: launches.length, lists });
  const guarded = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  const guardedHandle = guarded.kind === "answered" ? guarded.data.sessions.items[0]?.handle : undefined;
  cell("handles: the guard fixture lists a real handle", typeof guardedHandle === "string");
  await refusedSpawn("handles: a native override is refused before provisioning", launcher,
    { resume: guardedHandle ?? "ncs1_missing-listing-row-000000000", launchOptions: { resume: "another-session" } }, /saved-session fork source cannot be overridden/);
  cell("handles: no child was built for the refused override", launches.length === before.launches);

  // ---- a fork ----------------------------------------------------------------------------------------
  const forked = await call(launcher, "spawn", { name: "forker", cwd: project, events: false, resume: items[0]?.handle ?? "ncs1_missing-listing-row-000000000" }, 60000);
  cell("fork: a fresh handle is accepted", forked.kind === "answered" && forked.data.name === "forker", forked);
  cell("fork: the connector received the native id with host-only provenance, never the handle", launches.at(-1)?.resume === "native-session-alpha" && launches.at(-1)?.resumeFromHandle === true, launches.at(-1));
  const source = launches.at(-1)?.resumeSource;
  cell("fork: launch receives the approved directory, store and revision",
    source?.cwd === cwd && source.store === "fixture-store-a" && source.revision === "rev-1" && Object.isFrozen(source), source);
  cell("fork: the seat joined the mesh", await until(() => existsSync(ready)));
  cell("fork: the source session's bytes are unchanged and the fork wrote its own file",
    sha(transcript("native-session-alpha")) === sourceHash && existsSync(join(store, "fork-of-native-session-alpha.jsonl")));
  const inspected = await call(launcher, "inspect", { name: "forker" });
  cell("fork: inspection exposes only the connector's opaque retained reference",
    inspected.kind === "answered" && inspected.data.resume?.source === retainedRef && !JSON.stringify(inspected.data).includes("native-session-alpha"), inspected);
  await refusedSpawn("retaken handle: a handle a launch already took refuses another request", launcher, { name: "forker", identity: "forker_two", resume: items[0]?.handle ?? "ncs1_missing-listing-row-000000000" }, /already taken by another launch/);
  if (inspected.kind === "answered") await invokeCommand(launcher.nc, a.space, launcher.service, "despawn", { graceful: false }, { deadlineMs: 30000, target: { mode: "owner", owner, actor: "forker", lifecycleUid: inspected.data.lifecycleUid } }).catch(() => undefined);
  await until(async () => (await call(launcher, "inspect", { name: "forker" })).kind !== "answered");

  const despawnSeat = async (actor: string) => {
    const seat = await call(launcher, "inspect", { name: actor });
    if (seat.kind !== "answered") return;
    await invokeCommand(launcher.nc, a.space, launcher.service, "despawn", { graceful: false }, { deadlineMs: 30000, target: { mode: "owner", owner, actor, lifecycleUid: seat.data.lifecycleUid } }).catch(() => undefined);
    await until(async () => (await call(launcher, "inspect", { name: actor })).kind !== "answered");
  };

  const foreignAdmin = { owner: otherOwner, actor: "launcher", uid: mintLifecycleUid() };
  const spawnStopSeat = async (actor: string) => {
    const spawned = await call(launcher, "spawn", { name: "saved_stop", identity: actor, agent: "claude", runtime: "pty", cwd, events: false }, 30000);
    assert.ok(spawned.kind === "answered", JSON.stringify(spawned));
    const goalId = spawned.data.goalId;
    assert.ok(typeof goalId === "string" && goalId, "the fixture launch needs a spawn goal");
    const uid = spawned.data.uid;
    assert.ok(typeof uid === "string" && uid, "the spawn acceptance must name its lifecycle");
    // The spawn reply accepts the launch; only its terminal follows session proof and seat recording.
    const completed = await until(async () => {
      const read = await call(launcher, "goal-result", { goalId });
      assert.equal(read.kind, "answered", JSON.stringify(read));
      if (read.kind !== "answered" || read.data.result === undefined) return false;
      assert.equal(read.data.result.state, "succeeded", JSON.stringify(read.data.result));
      assert.equal(read.data.result.data?.lifecycleUid, uid);
      return true;
    });
    assert.ok(completed, "the exact fixture spawn did not reach its succeeded terminal");
    const live = participant!.manager["agents"].get(actor);
    assert.ok(live?.lifecycleUid === uid && live.agent === "claude" && live.handle.kind === "pty" && live.control && !live.seatHome && !live.handedOff && !live.delegated,
      "the exact lifecycle is an eligible local Claude seat");
    const chat = await savedChatAtStop(live.control, live.launch.cwd);
    assert.deepEqual(chat, { sessionId: stoppedSession, store: stoppedStore }, "the seat answers the exact saved-chat control query");
    const entry = participant!.manager["resumeEntryOf"](live, undefined, stoppedSession);
    delete entry.launch.sessionId;
    delete entry.launch.sessionStatePath;
    const checked = resumeAgentSchema.safeParse(entry);
    assert.ok(checked.success, checked.success ? "" : checked.error.issues.map(issue => issue.path.join(".")).join(", "));
    return { owner, actor, lifecycleUid: live.lifecycleUid };
  };
  const remote = participant.remote;
  const authorizeAdmin = remote.authorizeAdmin;
  // Use the scripted PTY even when the optional native Claude checks are enabled later in this suite.
  const nativeConnector = nativeClaude ? registry.resolve<import("@cotal-ai/core").Connector>("connector", "claude") : undefined;
  const controlArtifacts: string[] = [];
  const stopControl = controlEndpoint(a.space, "saved-stop-fixture", controlArtifacts);
  const stopConnector: import("@cotal-ai/core").Connector = {
    kind: "connector", name: "claude", requires: ["node"], supportsResume: true,
    supportsSleep: true, supportsSessionContinuation: true, supportsSessionReopen: true,
    sessions: { list: async ({ cwd: dir }) => ({
      supported: true, store: stoppedStore,
      sessions: dir === cwd && existsSync(transcript(stoppedSession)) ? [{
        id: stoppedSession, title: "Keep this chat after Stop", state: "saved",
        revision: sha(transcript(stoppedSession)),
      }] : [],
    }),
      stoppedRevision: async ({ cwd: dir, id, store: selected }) =>
        dir === cwd && id === stoppedSession && selected === stoppedStore ? sha(transcript(id)) : undefined },
    buildLaunch: o => {
      if (o.validateOnly) return { command: process.execPath, args: [] };
      assert.ok(o.lifecycleUid);
      const sessionId = o.reopenSession ?? o.continueSession ?? stoppedSession;
      assert.equal(sessionId, stoppedSession);
      assert.ok(existsSync(transcript(sessionId)));
      const sessionStatePath = join(root, `${o.lifecycleUid}.session.json`);
      writeFileSync(sessionStatePath, JSON.stringify({ version: 1, sessionId, status: "running" }), { mode: 0o600 });
      return { ...childLaunch(o), control: stopControl, sessionStatePath };
    },
  };
  if (nativeConnector) registry.unregister("connector", "claude");
  registry.register(stopConnector);
  // Give this caller the cross-owner operator decision while the real Manager still gates the verb and lifecycle.
  remote.authorizeAdmin = async (caller) => caller.owner === foreignAdmin.owner && caller.actor === foreignAdmin.actor &&
    caller.lifecycleUid === foreignAdmin.uid || await authorizeAdmin(caller);
  const stopServer = createControlServer(socket => {
    socket.on("error", () => {});
    serverExchange(socket, stopControl, ({ request, seal }) => {
      const { op, directory } = JSON.parse(request);
      const reply = op === "saved-chat" && directory === cwd ? { ok: true, sessionId: stoppedSession, store: stoppedStore }
        : op === "session" ? { ok: true, sessionId: stoppedSession, confirmed: true } : { ok: false };
      socket.end(seal(JSON.stringify(reply)).line);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      stopServer.once("error", reject);
      stopServer.listen(stopControl.path, () => {
        stopServer.off("error", reject);
        resolve();
      });
    });
    const ownerSeat = await spawnStopSeat("owner_stop_control");
    const ownerTarget = { mode: "owner", ...ownerSeat } as const;
    const olderSurface = { ...launcher.service, commands: new Map(launcher.service.commands) };
    assert.ok(olderSurface.commands.delete("stop-keep-chat"));
    assert.ok(olderSurface.commands.has("sleep") && olderSurface.commands.has("despawn"));
    const { nc: ownerConnection } = launcher;
    const publish = ownerConnection.publish;
    const published: string[] = [];
    ownerConnection.publish = (subject, data, options) => {
      published.push(subject);
      return publish.call(ownerConnection, subject, data, options);
    };
    const unsupported = await invokeCommand(ownerConnection, a.space, olderSurface, "stop-keep-chat", {}, { deadlineMs: 30000, target: ownerTarget })
      .then(() => false, (error: unknown) => error instanceof core.EpEnvelopeError && error.code === "not-found" && error.outcome === "not-executed")
      .finally(() => { ownerConnection.publish = publish; });
    const untouched = participant.manager["agents"].get(ownerSeat.actor);
    cell("an older Manager surface refuses explicit Stop without substituting sleep or despawn", unsupported && published.length === 0 &&
      !!untouched && untouched.lifecycleUid === ownerSeat.lifecycleUid && untouched.handle.status() === "running" &&
      readSeatRecord(root, a.space, ownerSeat.actor)?.state !== "ended", { unsupported, published: published.length });

    // ---- the session an agent holds, for whoever may stop it -------------------------------------------
    type Reader = Pick<Awaited<ReturnType<typeof open>>, "nc" | "service">;
    const sessionOf = async (c: Reader, target: { mode: "owner" | "any"; owner: string; actor: string; lifecycleUid: string }): Promise<{ id?: string; refused?: string }> => {
      try {
        const { reply } = await invokeCommand(c.nc, a.space, c.service, "agent-session", {}, { deadlineMs: 15000, target });
        return reply.ok ? { id: (reply.data as { sessionId?: string }).sessionId } : { refused: String(reply.error?.code) };
      } catch (error) { return { refused: /REFUSED BY THE BROKER/.test((error as Error).message) ? "broker" : (error as Error).message }; }
    };
    const ownName = await sessionOf(launcher, ownerTarget);
    cell("the owner's sign-in reads the session of their agent", ownName.id === stoppedSession, ownName);
    const row = await call(launcher, "inspect", { name: ownerSeat.actor }), listing = await call(launcher, "ps");
    cell("ps and inspect of that agent hold no session", row.kind === "answered" && listing.kind === "answered" &&
      JSON.stringify(listing.data).includes(ownerSeat.lifecycleUid) && !JSON.stringify([row.data, listing.data]).includes(stoppedSession));
    const member = await sessionOf(otherLauncher, ownerTarget);
    cell("another member's sign-in can't ask for it", member.refused === "broker", member);
    const olderName = { ...launcher.service, commands: new Map(launcher.service.commands) };
    olderName.commands.delete("agent-session");
    const older = await sessionOf({ nc: launcher.nc, service: olderName }, ownerTarget);
    cell("an older Manager surface has no such read", older.id === undefined && older.refused !== undefined && older.refused !== "broker", older);

    const sessions = participant.manager["seatLaunch"].harnessSessions;
    const clock = sessions["host"];
    const realNow = clock.now;
    let now = Date.now();
    clock.now = () => now;
    try {
      const ownStop = await invokeCommand(launcher.nc, a.space, launcher.service, "stop-keep-chat", {}, { deadlineMs: 30000, target: ownerTarget });
      const offer = ownStop.reply.ok ? (ownStop.reply.data as { stopped?: boolean; savedChat?: { handle: string } }) : undefined;
      cell("the owner can Stop an eligible seat and receive a saved-chat offer", offer?.stopped === true &&
        /^ncs1_[A-Za-z0-9_-]+$/.test(offer.savedChat?.handle ?? ""), ownStop.reply);
      const handle = offer?.savedChat?.handle;
      assert.ok(handle, "the expiry check requires a Stop-issued handle");
      const resume = { caller: launcher.issued, connector: stopConnector, cwd, requestId: "same-stop-resume" };
      now += 119_999;
      const valid = await sessions.resolve(handle, resume);
      now++;
      const expired = await sessions.resolve(handle, resume);
      cell("a Stop-issued handle expires at 120 seconds even for its bound request", "sessionId" in valid &&
        valid.sessionId === stoppedSession && "refusal" in expired && /expired/.test(expired.refusal));
    } finally { clock.now = realNow; }

    if (process.platform === "linux") {
      const { lockExclusiveNb, readRunEnding } = await import("@cotal-ai/seat");
      const { matchingSeatEnding } = await import("../src/seat-ending.js");
      const seat = await spawnStopSeat("owner_stop_unsaved");
      const live = participant.manager["agents"].get(seat.actor);
      assert.ok(live?.lifecycleUid === seat.lifecycleUid && live.restart?.armed && live.launch.sessionId === stoppedSession,
        "the fixture proved its resumable session");
      const ending = matchingSeatEnding(root, a.space, seat.actor, iid, seat.lifecycleUid);
      assert.ok(ending?.row.state === "running", "Stop fixture needs a matching live run ending");
      const sourceHash = sha(transcript(stoppedSession));
      const fd = openSync(ending.target.path, "r+");
      try {
        assert.ok(lockExclusiveNb(fd), "hold the real ending file across Stop");
        const target = { mode: "owner", ...seat } as const;
        const { reply } = await invokeCommand(launcher.nc, a.space, launcher.service, "stop-keep-chat", {}, { deadlineMs: 30000, target });
        const ended = readSeatRecord(root, a.space, seat.actor);
        const stillManaged = participant.manager["agents"].has(seat.actor);
        const listed = await call(launcher, "harness-sessions", { agent: "claude", cwd });
        const row: { title: string; handle: string } | undefined = listed.kind === "answered" && listed.data.sessions.supported === true
          ? listed.data.sessions.items.find((item: { title: string }) => item.title === "Keep this chat after Stop") : undefined;
        const exact = row ? await sessions.resolve(row.handle, {
          caller: launcher.issued, connector: stopConnector, cwd, requestId: "discover-after-unknown-stop",
        }) : undefined;
        const exit = live.handle.status();
        const onDisk = readRunEnding(ending.target.path).state;
        cell("an unsaved ending returns unknown after retirement and the owner can still find the exact saved chat",
          !reply.ok && reply.error?.code === "unavailable" && reply.error.outcome === "unknown" &&
          /could not be saved/.test(reply.error.message) && !/savedChat|ncs1_/.test(JSON.stringify(reply)) && onDisk === "running" &&
          ended?.state === "ended" && ended.agent.identity.lifecycleUid === seat.lifecycleUid &&
          ended.agent.launch.sessionId === undefined && !stillManaged && exit === "exited" &&
          exact && "sessionId" in exact && exact.sessionId === stoppedSession && sha(transcript(stoppedSession)) === sourceHash,
          { reply, record: ended?.state, stillManaged, exit, onDisk, listed: Boolean(row), exact: Boolean(exact && "sessionId" in exact) });
      } finally { closeSync(fd); }
    }

    const foreignSeat = await spawnStopSeat("owner_stop_target");
    const creds = await mintCreds(a.auth, newIdentity(), "manager-caller", {
      principal: { owner: foreignAdmin.owner, actor: foreignAdmin.actor }, lifecycleUid: foreignAdmin.uid,
      managerInstanceId: iid, capabilities: ["admin"],
    });
    const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds, tls: false }) });
    callers.push(nc);
    const svc = await resolveService(nc, a.space, "manager", foreignAdmin, { instanceId: iid, commands: ["stop-keep-chat", "agent-session"] });
    const foreignTarget = { mode: "any", ...foreignSeat } as const;
    const operator = await sessionOf({ nc, service: svc }, foreignTarget);
    const admins = remote.authorizeAdmin;
    remote.authorizeAdmin = authorizeAdmin;
    const demoted = await sessionOf({ nc, service: svc }, foreignTarget);
    const { reply: demotedStop } = await invokeCommand(nc, a.space, svc, "stop-keep-chat", {}, { deadlineMs: 30000, target: foreignTarget });
    remote.authorizeAdmin = admins;
    cell("an operator reads the session of another owner's agent, and not once the admin right is gone",
      operator.id === stoppedSession && demoted.refused === "permission-denied", { operator, demoted });
    cell("a Stop of another owner's agent without the admin right is refused as not executed, and the agent runs on",
      !demotedStop.ok && demotedStop.error?.code === "permission-denied" && demotedStop.error.outcome === "not-executed" &&
      readSeatRecord(root, a.space, foreignSeat.actor)?.state === "live", demotedStop);
    const result = await invokeCommand(nc, a.space, svc, "stop-keep-chat", {}, { deadlineMs: 30000,
      target: { mode: "any", ...foreignSeat } });
    const ended = readSeatRecord(root, a.space, foreignSeat.actor);
    cell("an operator can Stop another owner's lifecycle without receiving a saved-chat offer", result.reply.ok &&
      (result.reply.data as { stopped?: boolean }).stopped === true && !Object.hasOwn(result.reply.data as object, "savedChat") &&
      ended?.state === "ended" && ended.agent.identity.lifecycleUid === foreignSeat.lifecycleUid, { reply: result.reply, record: ended?.state });
  } finally {
    if (stopServer.listening) await new Promise<void>(resolve => stopServer.close(() => resolve()));
    for (const dir of controlArtifacts) rmSync(dir, { recursive: true, force: true });
    remote.authorizeAdmin = authorizeAdmin;
    registry.unregister("connector", "claude");
    if (nativeConnector) registry.register(nativeConnector);
  }
  const fresh = async (dir = project): Promise<any[]> => {
    const r = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: dir });
    return r.kind === "answered" && r.data.sessions.supported ? r.data.sessions.items : [];
  };
  const missing = "ncs1_missing-listing-row-000000000";

  // ---- a fork whose bytes the Manager captures --------------------------------------------------------
  const capturedRows = async (): Promise<any[]> => {
    const r = await call(launcher, "harness-sessions", { agent: "sessions-approved", cwd: project });
    return r.kind === "answered" && r.data.sessions.supported ? r.data.sessions.items : [];
  };
  const capturedFork = await call(launcher, "spawn", { name: "capturer", cwd: project, events: false, resume: (await capturedRows())[0]?.handle ?? missing }, 60000);
  const capturedLaunch = approvedLaunches.at(-1);
  cell("capture: redeeming a handle captures the listed row at its store and revision, with the Manager's folder rule, and hands the bytes to the launch",
    capturedFork.kind === "answered" && JSON.stringify(captures.at(-1)) === JSON.stringify({ id: "native-session-alpha", store: storeId, revision: "rev-1", cwd, folderRule: [undefined, "is writable by every local account"] }) &&
    capturedLaunch?.resume === "native-session-alpha" && capturedLaunch.store === storeId && capturedLaunch.snapshot === "snapshot of native-session-alpha at rev-1",
    { capturedFork, captures: captures.at(-1), capturedLaunch });
  const capturedSeat = await call(launcher, "inspect", { name: "capturer" });
  cell("capture: the seat's record keeps no source id", capturedSeat.kind === "answered" && capturedSeat.data.resume === undefined &&
    !JSON.stringify(capturedSeat.data).includes("native-session-alpha"), capturedSeat);
  await despawnSeat("capturer");
  captureFailure = true;
  const launchesBeforeFailure = approvedLaunches.length;
  await refusedSpawn("capture: a capture the connector refuses refuses the launch before provisioning", launcher,
    { name: "capturer", identity: "capturer_two", resume: (await capturedRows())[0]?.handle ?? missing }, /changed or is gone since it was listed/);
  captureFailure = false;
  cell("capture: no child was built for the refused capture", approvedLaunches.length === launchesBeforeFailure);

  const direct = { name: "capturer", identity: "capturer_named", agent: "sessions-named", cwd: project, events: false, resume: "native-session-alpha" };
  const wrongDirectory = await call(launcher, "spawn", { ...direct, cwd: elsewhere }, 30000);
  cell("named resume: another directory refuses before launch without exposing the store's error",
    wrongDirectory.kind === "manager-refused" && wrongDirectory.error?.outcome === "not-executed" &&
    !JSON.stringify(wrongDirectory).includes("private store") && approvedLaunches.length === launchesBeforeFailure, wrongDirectory);
  const named = await call(launcher, "spawn", direct, 60000);
  const namedLaunch = approvedLaunches.at(-1);
  cell("named resume: the Manager passes the captured source to the new seat without handle provenance",
    named.kind === "answered" && namedLaunch?.resume === direct.resume && namedLaunch.fromHandle === undefined &&
    namedLaunch.snapshot === "snapshot of native-session-alpha at rev-1" && sha(transcript(direct.resume)) === sourceHash,
    { named, namedLaunch });
  await despawnSeat("capturer_named");

  // ---- one handle, two spawns at once ----------------------------------------------------------------
  // The Manager's second listing is held until both requests could have reached it.
  const raceHandle = (await fresh())[0]?.handle ?? missing;
  const raceLaunches = launches.length;
  let openListings = holdListings();
  const racing = ["race_one", "race_two"].map((identity) => call(launcher, "spawn", { name: "forker", identity, cwd: project, events: false, resume: raceHandle }, 60000));
  await until(() => listWaiters >= 2, 30);
  openListings();
  const raced = await Promise.all(racing);
  const won = raced.filter((r) => r.kind === "answered");
  const lost = raced.filter((r) => r.kind === "manager-refused" && r.code === "failed-precondition" && /already taken by another launch/.test(JSON.stringify(r.error)));
  cell("race: two spawns naming one handle at once launch one seat, and the other is refused before provisioning",
    won.length === 1 && lost.length === 1 && launches.length === raceLaunches + 1, { raced, launched: launches.length - raceLaunches });
  for (const actor of ["race_one", "race_two"]) await despawnSeat(actor);

  // ---- a handle that expires while the Manager reads the store again ---------------------------------
  const harnessSessions = (participant.manager as any).seatLaunch.harnessSessions;
  const lateHandle = (await fresh())[0]?.handle ?? missing;
  const lateLaunches = launches.length;
  openListings = holdListings();
  const late = call(launcher, "spawn", { name: "forker", identity: "late_one", cwd: project, events: false, resume: lateHandle }, 60000);
  await until(() => listWaiters >= 1, 100);
  harnessSessions.host.now = () => Date.now() + 121_000;
  openListings();
  const lateResult = await late;
  harnessSessions.host.now = undefined;
  cell("expiry: a handle whose 120 seconds end during the Manager's second listing is refused before provisioning",
    lateResult.kind === "manager-refused" && lateResult.code === "failed-precondition" && /has expired/.test(JSON.stringify(lateResult.error)) && launches.length === lateLaunches, lateResult);
  await despawnSeat("late_one");

  // ---- the store a handle was listed from ------------------------------------------------------------
  const storeHandle = (await fresh())[0]?.handle ?? missing;
  storeId = "fixture-store-b";
  await refusedSpawn("store: a handle refuses when the connector now reads another store", launcher, { identity: "store_one", resume: storeHandle }, /can no longer be read from the store it was listed from/);
  storeId = "fixture-store-a";
  const revisionHandle = (await fresh())[0]?.handle ?? missing;
  for (const s of saved) if (s.cwd === cwd) s.revision = "rev-2";
  await refusedSpawn("store: a record whose revision changed since the listing refuses, though its updatedAt did not", launcher, { identity: "revision_one", resume: revisionHandle }, /changed or is gone since it was listed/);
  for (const s of saved) if (s.cwd === cwd) s.revision = "rev-1";
  storeId = "";
  const unbound = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project });
  storeId = "fixture-store-a";
  cell("store: a listing that names no store is refused and issues no handle", unbound.kind === "manager-refused" && unbound.code === "internal", unbound);
  for (const actor of ["store_one", "revision_one"]) await despawnSeat(actor);

  // ---- seat modes ------------------------------------------------------------------------------------
  await refusedSpawn("unsupported mode: a seat mode the connector does not list is refused", launcher, { identity: "moder_one", launchOptions: { "seat-mode": "headless" } }, /offers seat modes .*interactive.*structured.* on this host, not .*headless/);
  await refusedSpawn("unsupported mode: a connector without a selector refuses any seat mode", launcher, { config: "plainer", launchOptions: { "seat-mode": "interactive" } }, /sessions-plain connector offers no seat modes/);
  const paneBefore = paneSpawns;
  await refusedSpawn("unsupported mode: structured is refused on a runtime that is not the local pty child", launcher, { identity: "moder_two", runtime: "pane-sim", launchOptions: { "seat-mode": "structured" } }, /runtime .*pane-sim.* does not run the seat as a local child/);
  cell("unsupported mode: the refused runtime launched nothing", paneSpawns === paneBefore, paneSpawns);
  const modeLaunch = await call(launcher, "spawn", { name: "forker", identity: "moder_three", cwd: project, events: false, launchOptions: { "seat-mode": "structured" } }, 60000);
  cell("supported mode: structured on the pty runtime reaches the connector as the launch option it named",
    modeLaunch.kind === "answered" && launches.at(-1)?.launchOptions?.["seat-mode"] === "structured" && launches.at(-1)?.resume === undefined, { modeLaunch, last: launches.at(-1) });
  const modeSeat = await call(launcher, "inspect", { name: "moder_three" });
  if (modeSeat.kind === "answered") await invokeCommand(launcher.nc, a.space, launcher.service, "despawn", { graceful: false }, { deadlineMs: 30000, target: { mode: "owner", owner, actor: "moder_three", lifecycleUid: modeSeat.data.lifecycleUid } }).catch(() => undefined);
  await until(async () => (await call(launcher, "inspect", { name: "moder_three" })).kind !== "answered");

  // ---- a full handle table ---------------------------------------------------------------------------
  // A handle and a cursor issued first, then listings of 32 until the Manager's table is full.
  const keptList = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, limit: 1 });
  const keptHandle = keptList.kind === "answered" ? keptList.data.sessions.items[0]?.handle : undefined;
  const keptCursor = keptList.kind === "answered" ? keptList.data.nextCursor : undefined;
  let exhausted: Outcome | undefined;
  for (let i = 0; i <= 4096 / 32 && exhausted === undefined; i++) {
    const r = await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: bulk, limit: 32 });
    if (r.kind !== "answered") exhausted = r;
  }
  cell("full table: a listing past the handles this Manager keeps is resource-exhausted", exhausted?.kind === "manager-refused" && exhausted.code === "resource-exhausted", exhausted);
  await refusedSpawn("full table: a handle issued before the table filled still resolves within its 120 seconds", launcher, { identity: "kept_one", resume: keptHandle ?? missing, cwd: elsewhere }, /listed for another directory/);
  const keptPage = keptCursor ? await call(launcher, "harness-sessions", { agent: "sessions-probe", cwd: project, cursor: keptCursor }) : undefined;
  cell("full table: a cursor issued before the table filled still serves its next page", keptPage?.kind === "answered" && keptPage.data.sessions.items.length === 1, keptPage);

  // ---- old clients -----------------------------------------------------------------------------------
  const r58 = JSON.parse(readFileSync(new URL("./fixtures/manager-r58-digests.json", import.meta.url), "utf8")) as { commands: Record<string, { input: string; output: string; capability: string }> };
  const current = new Map(managerClusterDocument().commands.map(c => [c.name, c]));
  const changedInputs = new Set(["prepare-preservation", "run-status", "spawn", "define-persona", "ps", "inspect"]);
  const changedOutputs = new Set(["status", "ps", "inspect", "run-status", "show-persona", "list-personas", "vitals"]);
  const drifted = Object.entries(r58.commands).filter(([name, d]) => {
    const c = current.get(name);
    return !c || (c.inputDigest !== d.input) !== changedInputs.has(name)
      || (c.outputDigest !== d.output) !== changedOutputs.has(name) || c.capability !== d.capability;
  }).map(([name]) => name);
  const added = [...current.keys()].filter(name => !Object.hasOwn(r58.commands, name)).sort();
  cell("old clients: only the listed input and output contracts changed; new commands are additive",
    drifted.length === 0 && added.join(",") === "add-skill-package,agent-app-account,agent-app-manage,agent-apps,agent-session,agent-skills,change-agent-skills,chat-receive,chat-send,harness-sessions,set-limits,skill-packages,sleep,stop-keep-chat,wake", { drifted, added });
  const shippedR67 = {
    ps: "sha256:a21067b1c73eeb5993406580b6c63dfdaec322cec194f673dfc6ed32e3454fe1",
    inspect: "sha256:c8b1d108756dd6072ded85a86cfa3a77758bf828ceef65b63e8d27cbf90aa153",
  } as const;
  const psDigest = current.get("ps")?.outputDigest;
  const inspectDigest = current.get("inspect")?.outputDigest;
  cell("revision 83 retains the closed ps and inspect row output changes from revision 67",
    managerClusterDocument().revision === 83 && typeof psDigest === "string" && typeof inspectDigest === "string" &&
      psDigest !== shippedR67.ps && inspectDigest !== shippedR67.inspect,
    { revision: managerClusterDocument().revision, shippedR67, current: { ps: psDigest, inspect: inspectDigest } });
  const legacy = await call(launcher, "spawn", { name: "plainer", config: "plainer", cwd: project, events: false, resume: "legacy-native-id" }, 60000);
  cell("old clients: a plain resume still reaches the connector without handle provenance", legacy.kind === "answered" && launches.at(-1)?.resume === "legacy-native-id" && launches.at(-1)?.resumeFromHandle === undefined && launches.at(-1)?.resumeSource === undefined, { legacy, last: launches.at(-1) });
  const legacySeat = await call(launcher, "inspect", { name: "plainer" });
  if (legacySeat.kind === "answered") await invokeCommand(launcher.nc, a.space, launcher.service, "despawn", { graceful: false }, { deadlineMs: 30000, target: { mode: "owner", owner, actor: "plainer", lifecycleUid: legacySeat.data.lifecycleUid } }).catch(() => undefined);
  const noMode = launches.filter((l) => l.launchOptions?.["seat-mode"] === undefined).length;
  cell("old clients: a launch without seat-mode keeps the connector's default", noMode >= 2, launches);
  if (nativeClaude) {
    const fixture = nativeClaude;
    const requests = fixture.requestCount();
    const unsafe = await fixture.withWorldWritableProject(() => call(launcher, "harness-sessions", { agent: "claude", cwd }));
    cell("Claude owner: a project every account can write does not offer a picker", unsafe.kind === "answered" && unsafe.data.sessions.supported === false);
    const listed = await call(launcher, "harness-sessions", { agent: "claude", cwd });
    const wrongFolder = await call(launcher, "harness-sessions", { agent: "claude", cwd: elsewhere });
    const rows = listed.kind === "answered" && listed.data.sessions.supported ? listed.data.sessions.items : [];
    const body = JSON.stringify(listed);
    cell("Claude owner: one opaque row without native id, path or transcript text", rows.length === 1 && /^ncs1_[A-Za-z0-9_-]{24,96}$/.test(rows[0]?.handle)
      && Object.keys(rows[0]).sort().join(",") === "handle,state,title,updatedAt"
      && ![fixture.source, fixture.profile, fixture.sourceToken, cwd].some((secret) => body.includes(secret)));
    cell("Claude owner: another folder is empty, and listing makes no provider request", wrongFolder.kind === "answered"
      && wrongFolder.data.sessions.supported && wrongFolder.data.sessions.items.length === 0 && fixture.requestCount() === requests);
    const handle = rows[0]?.handle;
    assert.equal(typeof handle, "string", "Claude did not issue a saved-session handle");
    const launch = { name: claudeFork, cwd, model: fixture.model, events: false, resume: handle };
    await refusedSpawn("Claude owner: a different caller cannot use the handle", second, launch, /issued to another caller/);
    await refusedSpawn("Claude owner: a different folder cannot use the handle", launcher, { ...launch, cwd: elsewhere }, /listed for another directory/);
    await refusedSpawn("Claude owner: an unknown handle cannot start a seat", launcher,
      { ...launch, resume: `ncs1_${"B".repeat(32)}` }, /expired|not issued/i);
    await fixture.withOtherProfile(async () => {
      const otherList = await call(launcher, "harness-sessions", { agent: "claude", cwd });
      const otherRows = otherList.kind === "answered" && otherList.data.sessions.supported ? otherList.data.sessions.items : [];
      cell("Claude owner: the other launch profile independently lists the matching native record", otherRows.length === 1
        && otherRows[0]?.updatedAt === rows[0]?.updatedAt && otherRows[0]?.handle !== handle);
      await refusedSpawn("Claude owner: an identical native ID and mtime in another store cannot redeem the handle", launcher, launch, /store|profile/i);
    });
    const relist = async (): Promise<string> => {
      const result = await call(launcher, "harness-sessions", { agent: "claude", cwd });
      const freshHandle = result.kind === "answered" && result.data.sessions.supported && result.data.sessions.items[0]?.handle;
      assert.equal(typeof freshHandle, "string", "Claude did not issue a fresh saved-session handle");
      return freshHandle;
    };
    const revisionHandle = await relist();
    await fixture.replaceSourceAtSameMtime();
    await refusedSpawn("Claude owner: replacing the record at the same mtime invalidates the handle", launcher,
      { ...launch, resume: revisionHandle }, /changed or is gone since it was listed/);
    await refusedSpawn("Claude owner: a raw native flag cannot redirect a handle fork", launcher,
      { ...launch, resume: await relist(), launchOptions: { resume: "another-session" } }, /raw native launch options/);
    await refusedSpawn("Claude owner: a saved handle cannot start a structured seat", launcher,
      { ...launch, resume: await relist(), launchOptions: { "seat-mode": "structured" } }, /requires an interactive seat/);
    cell("Claude owner: refused spawns made no provider requests", fixture.requestCount() === requests);
    cell("Claude owner: refused spawns created no fork and left both originals unchanged", await fixture.onlyOriginals());
    fixture.replaceAfterBuild();
    const fork = await call(launcher, "spawn", { ...launch, resume: await relist(), prompt: `Reply with ${fixture.forkToken}. ECHO:${fixture.forkToken}` }, 90_000);
    cell("Claude owner: the source was replaced after launch build and before the native child", fixture.handoffReplaced());
    cell("Claude owner: the handle starts an interactive fork", fork.kind === "answered" && fork.data.name === claudeFork, fork.kind);
    cell("Claude owner: the distinct fork has both assistant replies in order", fork.kind === "answered" && await until(() => fixture.hasFork(), 450));
    cell("Claude owner: the fork sees the approved prefix and not the post-build replacement", fixture.providerSawPrefix(fixture.forkToken, true));
    cell("Claude owner: the source transcript is byte-for-byte unchanged", await fixture.sourceUnchanged());
    const fresh = await call(launcher, "spawn", { name: claudeFork, identity: claudeFresh, cwd, model: fixture.model, events: false,
      prompt: `Reply with ${fixture.freshToken}. ECHO:${fixture.freshToken}` }, 90_000);
    cell("Claude owner: a fresh launch answers without inheriting the saved prefix", fresh.kind === "answered"
      && await until(() => fixture.hasFreshSession(), 450) && fixture.providerSawPrefix(fixture.freshToken, false) && await fixture.sourceUnchanged());
    const idleName = "claude_idle_fork";
    const beforeIdle = fixture.requestCount();
    await call(launcher, "spawn", { ...launch, identity: idleName, resume: await relist() }, 90_000);
    async function retainedRef(name: string): Promise<string> {
      const out = await call(launcher, "inspect", { name });
      const ref = out.kind === "answered" ? out.data.resume?.source : undefined;
      assert.match(ref ?? "", /^cfr1_[A-Za-z0-9_-]{24}$/);
      assert.ok(!JSON.stringify(out).includes(fixture.source));
      return ref;
    }
    const usedRef = await retainedRef(claudeFork), idleRef = await retainedRef(idleName);
    const idleText = await fixture.retainedText(idleRef);
    cell("Claude recovery: the idle fork is on disk before a first turn", idleRef !== usedRef && idleText.length > 0 && fixture.requestCount() === beforeIdle);
    const rejected = await core.submitAndFollowGoal(launcher.nc, a.space, "manager", launcher.issued, 45_000,
      (signal) => invokeCommand(launcher.nc, a.space, launcher.service, "spawn",
        { ...launch, identity: "claude_unrelated", resume: usedRef }, { deadlineMs: 30_000, signal }));
    cell("Claude recovery: a new lifecycle cannot use the retained reference", !rejected.reply.ok &&
      rejected.reply.error?.code === "failed" && /retained Claude fork.*missing or changed/.test(rejected.reply.error.message), rejected.reply.error);
    const attempt = "retained-claude-cut";
    const plan = await participant.manager.preparePreservation(attempt);
    const entries = plan.inventory.agents.filter((row) => row.name === claudeFork || row.name === idleName);
    assert.ok(plan.ok && entries.length === 2, "preservation did not prepare both Claude copies");
    cell("Claude recovery: inventory records just the two new opaque references", entries.every(row =>
      row.launch.forkSource === (row.name === claudeFork ? usedRef : idleRef)));
    const watching = control.manager["ep"];
    await watching.waitForPresenceSnapshot();
    const live = (name: string) => watching.getRoster().some((row) => row.card.id === `${owner}.${name}` && row.status !== "offline");
    assert.ok(await until(() => entries.every(({ name }) => live(name))), "both predecessor seats must be observed before the cut");
    assert.ok((await participant.manager.commitPreservation(attempt)).ok, "fixture did not stop the original Manager children");
    await fixture.hideOriginals();
    await participant.manager.stop();
    // The forced cut proves process exit but does not publish logical leave. Let the real broker
    // presence age out instead of asking recovery to disregard a still-live row.
    assert.ok(await until(() => entries.every(({ name }) => !live(name))), "predecessor presence did not expire after the cut");
    participant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall(token) });
    const inventory = { ...plan.inventory, agents: entries };
    const ownerAgain = await open("launcher");
    for (const replace of [false, true]) {
      const result = await fixture.withChangedFork(idleRef, replace, () => participant!.manager.resumePreserved(inventory));
      const state = await call(ownerAgain, "inspect", { name: claudeFork });
      cell(`Claude recovery: ${replace ? "replaced" : "missing"} native copy refuses without launching the batch`,
        !result.ok && /retained Claude fork.*missing or changed/.test(result.error ?? "") && state.kind !== "answered" &&
          entries.every(({ name }) => !live(name)), { error: result.error, state });
    }
    const restored = await participant.manager.resumePreserved(inventory);
    cell("Claude recovery: Manager reopens both copies with the original profile history absent", restored.ok, { error: restored.error });
    if (restored.ok) {
      for (const entry of entries) {
        const wasIdle = entry.name === idleName;
        const ref = wasIdle ? idleRef : usedRef;
        const state = await call(ownerAgain, "inspect", { name: entry.name });
        cell(`Claude recovery: ${entry.name} keeps the same lifecycle and reference`, state.kind === "answered" &&
          state.data.lifecycleUid === entry.identity.lifecycleUid && state.data.resume?.source === ref);
        const marker = wasIdle ? "CLAUDE-OWNER-FIRST" : "CLAUDE-OWNER-CONTINUED";
        const input = await invokeCommand(ownerAgain.nc, a.space, ownerAgain.service, "input", { text: `ECHO:${marker}` },
          { deadlineMs: 30000, target: { mode: "owner", owner, actor: entry.name, lifecycleUid: entry.identity.lifecycleUid } });
        cell(`Claude recovery: ${entry.name} writes a reply to the same native fork`, input.reply.ok &&
          await until(() => fixture.retainedReply(ref, marker), 400) && (wasIdle || fixture.providerSawPrefix(marker, true)), input.reply.error);
      }
    }
    await fixture.restoreSource();
    const explicitMarker = "CLAUDE-OWNER-EXPLICIT";
    const explicit = await call(ownerAgain, "spawn", { ...launch, identity: "claude_explicit", resume: fixture.source,
      prompt: `ECHO:${explicitMarker}` }, 90_000);
    cell("Claude owner: explicit native resume still forks the current source", explicit.kind === "answered" &&
      await until(() => fixture.sawEditedPrefix(explicitMarker), 450) && await fixture.sourceUnchanged(), explicit.kind);
  }
  if (nativeHermes) {
    const fixture = nativeHermes;
    const list = (dir = cwd) => call(launcher, "harness-sessions", { agent: "hermes", cwd: dir });
    const rowsOf = (listed: Outcome) => listed.kind === "answered" && listed.data.sessions.supported ? listed.data.sessions.items : [];
    const read = await list();
    const rows = rowsOf(read);
    const handle = rows[0]?.handle;
    const offered = typeof handle === "string" && /^ncs1_[A-Za-z0-9_-]{24,96}$/.test(handle);
    cell("Hermes owner: exact directory lists only one closed session under an opaque handle", offered && rows.length === 1 &&
      rows[0].title === "Saved Hermes session" && Object.keys(rows[0]).sort().join() === "handle,state,title,updatedAt" &&
      ![fixture.nativeId, fixture.profile, fixture.sourceText, cwd, "Fixture source prompt"].some((secret) => JSON.stringify(read).includes(secret)), read);
    if (offered) {
      const foreign = rowsOf(await list(elsewhere));
      cell("Hermes owner: the other directory independently lists its own session", foreign.length === 1 && foreign[0].title === "Foreign fixture");
      const launch = { name: hermesFork, cwd, model: fixture.model, events: false, resume: handle };
      const requests = fixture.requestCount();
      await refusedSpawn("Hermes owner: another caller cannot redeem the handle", second, launch, /issued to another caller/);
      await refusedSpawn("Hermes owner: another directory cannot redeem the handle", launcher, { ...launch, cwd: elsewhere }, /listed for another directory/);
      await fixture.changeSource();
      await refusedSpawn("Hermes owner: a stale record cannot be forked", launcher, launch, /changed or is gone since it was listed/);
      const source = await fixture.fingerprint();
      const relisted = rowsOf(await list());
      const freshHandle = relisted[0]?.handle;
      cell("Hermes owner: refusing and listing starts no model", typeof freshHandle === "string" && freshHandle !== handle && fixture.requestCount() === requests);
      const marker = "HERMES-SAVED-FORK";
      const fork = await call(launcher, "spawn", { ...launch, resume: freshHandle, prompt: `Reply with ${marker}. ECHO:${marker}` }, 90_000);
      cell("Hermes owner: the saved handle starts a new seat and carries the saved prefix", fork.kind === "answered" &&
        fork.data.name === hermesFork && await until(() => fixture.sawPrefix(marker), 450), { kind: fork.kind, providerRequests: fixture.requestCount() - requests });
      const inspected = await call(launcher, "inspect", { name: hermesFork });
      cell("Hermes owner: inspection reports only a local fork reference", inspected.kind === "answered" &&
        /^hfr1_[A-Za-z0-9_-]{24}$/.test(inspected.data.resume?.source) && !JSON.stringify(inspected.data.resume).includes(fixture.nativeId), inspected);
      cell("Hermes owner: the approved source database stayed unchanged by the fork", await fixture.fingerprint() === source);
    }
  }
  if (nativePi) {
    const fixture = nativePi;
    const list = (dir = cwd) => call(launcher, "harness-sessions", { agent: "pi", cwd: dir });
    const rowsOf = (listed: Outcome) => listed.kind === "answered" && listed.data.sessions.supported ? listed.data.sessions.items : [];
    const read = await list();
    const rows = rowsOf(read);
    const handle = rows[0]?.handle;
    const offered = typeof handle === "string" && /^ncs1_[A-Za-z0-9_-]{24,96}$/.test(handle);
    cell("Pi owner: exact directory lists its one saved session under an opaque handle", offered && rows.length === 1 &&
      rows[0].title === "Pi session" && Object.keys(rows[0]).sort().join() === "handle,state,title,updatedAt" &&
      ![fixture.nativeId, fixture.agentDir, fixture.sourceText, cwd].some((secret) => JSON.stringify(read).includes(secret)), read);
    if (offered) {
      const foreign = rowsOf(await list(elsewhere));
      cell("Pi owner: the other directory independently lists its own session", foreign.length === 1 && foreign[0].handle !== handle);
      const launch = { name: piFork, cwd, model: fixture.model, events: false, resume: handle };
      const requests = fixture.requestCount();
      await refusedSpawn("Pi owner: another caller cannot redeem the handle", second, launch, /issued to another caller/);
      await refusedSpawn("Pi owner: another directory cannot redeem the handle", launcher, { ...launch, cwd: elsewhere }, /listed for another directory/);
      await fixture.changeSource();
      const changed = fixture.requestCount();
      await refusedSpawn("Pi owner: a stale record cannot be forked", launcher, launch, /changed or is gone since it was listed/);
      const source = await fixture.fingerprint();
      const relisted = rowsOf(await list());
      const freshHandle = relisted[0]?.handle;
      cell("Pi owner: refusing and listing starts no model", typeof freshHandle === "string" && freshHandle !== handle &&
        changed > requests && fixture.requestCount() === changed, { requests, changed, now: fixture.requestCount() });
      const marker = "PI-SAVED-FORK";
      const fork = await call(launcher, "spawn", { ...launch, resume: freshHandle, prompt: `Reply with ${marker}. ECHO:${marker}` }, 90_000);
      cell("Pi owner: the saved handle starts a new seat and carries the saved prefix", fork.kind === "answered" &&
        fork.data.name === piFork && await until(() => fixture.sawPrefix(marker), 450), { kind: fork.kind, providerRequests: fixture.requestCount() - changed });
      cell("Pi owner: the source session stayed unchanged by the fork", await fixture.fingerprint() === source);
      const inspected = await call(launcher, "inspect", { name: piFork });
      cell("Pi owner: inspection reports only an opaque fork reference", inspected.kind === "answered" &&
        /^pfr1_[A-Za-z0-9_-]{24}$/.test(inspected.data.resume?.source) && ![fixture.nativeId, fixture.agentDir, cwd].some((secret) => JSON.stringify(inspected.data.resume).includes(secret)), inspected);
    }
    {
      const empty = await list(leaky);
      cell("Pi owner: an empty directory lists nothing and Pi creates no session folder for it", empty.kind === "answered" &&
        empty.data.sessions.supported && empty.data.sessions.items.length === 0 && !existsSync(fixture.sessionFolder(realpathSync(leaky))), empty);
    }
  }
} catch (error) {
  failed++; console.log(`FAIL fixture: ${(error as Error).stack}`);
} finally {
  for (const nc of callers) await nc.close().catch(() => {});
  try {
    await participant?.manager.stop({ withAgents: true }); await other?.manager.stop({ withAgents: true }); await control?.manager.stop();
  } finally {
    restoreClaudeLaunch?.();
    try { await nativePi?.close(); await nativeHermes?.close(); } finally {
      try { await nativeClaude?.close(); } finally {
        try { await service?.close(); } finally { await delivery?.stop(); await fx.close(); await new Promise<void>((r) => idp.close(() => r())); }
      }
    }
  }
}
console.log(`harness sessions: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
