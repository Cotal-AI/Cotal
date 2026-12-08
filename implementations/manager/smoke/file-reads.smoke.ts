import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// Manager revision 63 through a real broker, the shipped auth service, the delivery daemon and two
// registered Managers with the pty runtime. Three seats start in three folders of the suite's own
// directory, and the owner reads them.
//
//  - only the owner's interactive spawn-scoped view holds `list-files` and `read-file`, on its one
//    instance; the wrong owner, the wrong instance, a run-only view, a managed seat's view and a
//    static mint are refused or lack the commands, and the Manager refuses another owner itself;
//  - a folder is readable only once a seat started there, and stays readable after the seat stops
//    and after the Manager restarts;
//  - a 2 MiB file reads in pages whose bytes hash to the file's SHA-256, a `.env` is readable, and
//    a listing hides dot names unless asked and pages with a cursor;
//  - `..`, an absolute path, a symlink out, a symlink into a `.ssh` or `.cotal` directory, a binary
//    file, an oversized file and a folder no seat started in are refused with their reason;
//  - every reply fits the connection's `max_payload`, and a page carries at most a quarter of it;
//  - a 256 KiB page answers within twice the `harness-sessions` round trip plus the in-process cost of
//    encoding, parsing and decoding that page, at p95.
const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
const { createServer } = await import("node:http");
const { createRequire } = await import("node:module");
const { createHash } = await import("node:crypto");
const { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, truncateSync, writeFileSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { performance } = await import("node:perf_hooks");
const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const { mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, permissionsFor } = core;
const { connect } = await import("@nats-io/transport-node");
const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject } = auth;
const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
const { bootDeliveryDaemon } = await import("./_boot-delivery.js");
const { nativeRemoteManager } = await import("./_native-remote-manager.js");
const { remoteManagerClient, managerClusterArtifacts } = await import("../dist/index.js");
await import("../../runtime/dist/index.js");
const { emitSentinel } = await import("@cotal-ai/smoke-kit");
// A Manager runs as the `cotal` binary: a spawn re-runs this process's entry for the seat's bearer.
process.argv[1] = new URL("../../../bin/cotal.ts", import.meta.url).pathname;

let passed = 0, failed = 0;
const cell = (name: string, ok: unknown, seen?: unknown) => {
  if (ok) { passed++; console.log(`PASS ${name}`); return; }
  failed++; console.log(`FAIL ${name}${seen === undefined ? "" : ` - ${JSON.stringify(seen).slice(0, 2000)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => Promise<boolean> | boolean, tries = 300) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await wait(100); } return false; };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const KiB = 1024;

const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...await exportJWK(pair.publicKey), kid: "files-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => { if (q.url !== "/api/auth/jwks") { s.writeHead(404); s.end(); return; } s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const jwt = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
const fx = await startHostedAuthFixture("file-reads", 1); const a = fx.accounts[0]!;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });

// ---- the folders ------------------------------------------------------------------------------------
const root = join(fx.dir, "participant"), controlRoot = join(fx.dir, "control"), otherRoot = join(fx.dir, "other-participant");
const project = join(fx.dir, "project"), home = join(fx.dir, "home"), never = join(fx.dir, "never"), outside = join(fx.dir, "outside");
for (const dir of [join(root, ".cotal", "agents"), controlRoot, join(otherRoot, ".cotal", "agents"), join(project, "sub"), join(project, "many"), never, outside,
  join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".cotal")]) mkdirSync(dir, { recursive: true });
for (const r of [root, otherRoot]) writeFileSync(join(r, ".cotal", "agents", "filer.md"), "---\nname: filer\nagent: files-probe\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
// Text whose characters take one to four bytes, so a page boundary falls inside one.
const line = (i: number) => `línea ${i} ✓ 𝄞 "quoted" \\ tab\there\n`;
let bigText = "";
for (let i = 0; Buffer.byteLength(bigText) < 2 * KiB * KiB; i++) bigText += line(i);
const big = Buffer.from(bigText, "utf8");
writeFileSync(join(project, "big.txt"), big);
writeFileSync(join(project, ".env"), "API_TOKEN=fixture-token\n");
writeFileSync(join(project, "notes.md"), "# Notes\n");
writeFileSync(join(project, "sub", "deep.txt"), "deep\n");
writeFileSync(join(project, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
writeFileSync(join(project, "control.txt"), "plain \u001b[31mred\n");
writeFileSync(join(project, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
writeFileSync(join(project, "huge.txt"), ""); truncateSync(join(project, "huge.txt"), 16 * KiB * KiB + 1);
for (let i = 0; i < 250; i++) writeFileSync(join(project, "many", `f${String(i).padStart(3, "0")}`), `${i}\n`);
writeFileSync(join(outside, "secret.txt"), "outside secret\n");
writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
writeFileSync(join(home, ".aws", "credentials"), "[default]\n");
writeFileSync(join(home, ".gnupg", "pubring.kbx"), "ring\n");
writeFileSync(join(home, ".cotal", "state.json"), "{}\n");
writeFileSync(join(home, "readme.txt"), "home\n");
writeFileSync(join(never, "x.txt"), "never launched\n");
symlinkSync(join(outside, "secret.txt"), join(project, "link-out"));
symlinkSync(join(home, ".ssh", "id_ed25519"), join(project, "link-ssh"));
symlinkSync("notes.md", join(project, "link-in"));
symlinkSync(".ssh", join(home, "keys"));
symlinkSync(".cotal", join(home, "cotal-link"));

// ---- the fixture harness: a seat that joins, and an empty saved-session store for the baseline --------
const childLaunch = (o: import("@cotal-ai/core").LaunchOpts) => ({ command: process.execPath, args: [resolve("implementations/manager/smoke/native-participant-child.mjs")], env: {
  PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, COTAL_HOME: process.env.COTAL_HOME!,
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
  COTAL_OWNER: o.userAuth!.owner, COTAL_ACTOR: o.userAuth!.actor, COTAL_SENTINEL_CREDS: o.userAuth!.sentinelCredsPath,
  COTAL_BEARER_CMD: JSON.stringify(o.userAuth!.bearerCmd), COTAL_NATIVE_SINK: join(fx.dir, "sink"), COTAL_NATIVE_READY: join(fx.dir, `ready-${o.name}`),
} });
writeFileSync(join(fx.dir, "sink"), "");
registry.register({ kind: "connector", name: "files-probe", requires: ["node"], supportsResume: true,
  sessions: { list: async () => ({ supported: true as const, store: "files-store", sessions: [] }) },
  buildLaunch: (o: import("@cotal-ai/core").LaunchOpts) => childLaunch(o) } as import("@cotal-ai/core").Connector);

const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(controlRoot, a.space);
const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
grantActor(a.stateDir, { owner, actor: "runner", lifecycleUid: mintLifecycleUid(), scope: ["run"], allowSubscribe: [], allowPublish: [] });
const token = await jwt("owner"), otherToken = await jwt("other");

let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let participant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let other: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let control: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
const callers: Awaited<ReturnType<typeof connect>>[] = [];
try {
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: a.space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
  const humanCall = (idpToken: string) => async (request: any) => { const response = await fetch(`${service!.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) }); const body = await response.json() as any; if (!response.ok) throw new Error(`authority refused ${request.kind}: ${body.error}`); return body; };
  const controlCall = (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request });
  const startParticipant = () => nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service!.publicUrl!, execution: "runtime", call: humanCall(token) });
  control = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  participant = await startParticipant();
  other = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: otherRoot, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall(otherToken) });
  assert.equal(participant.owner, owner); assert.equal(other.owner, otherOwner);
  const iid = participant.state.instanceId;

  // ---- the mint ----------------------------------------------------------------------------------
  const commands = (profile: "manager-caller" | "agent", scope: string[], ledgerKind?: string) => {
    const uid = mintLifecycleUid();
    const perms = permissionsFor(profile, a.space, { owner, actor: "census", connId: "filesconn000000000", lifecycleUid: uid, ...(ledgerKind ? { readerId: "filesreader0000000" } : {}) } as never,
      (profile === "manager-caller" ? { capabilities: scope, lifecycleUid: uid, managerInstanceId: iid, ...(ledgerKind ? { ledgerKind } : {}) } : { capabilities: scope, lifecycleUid: uid }) as never) as { pub?: { allow?: string[] } };
    return (perms.pub?.allow ?? []).filter((row) => /\.ep\.(one|all|inst)\.manager\./.test(row));
  };
  const fileRows = (rows: string[]) => rows.filter((row) => /\.(read-file|list-files)\./.test(row));
  const interactive = fileRows(commands("manager-caller", ["spawn"], "interactive"));
  cell("mint: an interactive spawn view holds list-files and read-file on its one instance only",
    interactive.length === 2 && interactive.every((row) => row.includes(`.ep.inst.manager.${iid}.`)), interactive);
  for (const [label, rows] of [
    ["an interactive view without spawn", commands("manager-caller", ["run"], "interactive")],
    ["a managed seat's spawn view", commands("manager-caller", ["spawn"], "managed-agent")],
    ["a static spawn view", commands("manager-caller", ["spawn"])],
    ["an admin view", commands("manager-caller", ["spawn", "admin"])],
    ["a standing spawn-capable agent credential", commands("agent", ["spawn", "run", "admin"])],
  ] as const) cell(`mint: ${label} holds no file read row`, fileRows(rows as string[]).length === 0, fileRows(rows as string[]));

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
  type Outcome = { kind: "answered"; data: any; bytes: number } | { kind: "manager-refused"; code: string; reason?: string; error: any } | { kind: "broker-refused" } | { kind: "error"; message: string };
  let largestReply = 0;
  const call = async (c: Awaited<ReturnType<typeof open>>, command: string, args?: Record<string, unknown>, deadlineMs = 15000): Promise<Outcome> => {
    try {
      const r = await invokeCommand(c.nc, a.space, c.service, command, args, { deadlineMs });
      const bytes = Buffer.byteLength(JSON.stringify(r.reply));
      largestReply = Math.max(largestReply, bytes);
      if (r.reply.ok) return { kind: "answered", data: r.reply.data, bytes };
      const reason = (r.reply.error?.details as any[] | undefined)?.find((d) => d.kind === "ai.cotal.manager.file-refused")?.reason;
      return { kind: "manager-refused", code: String(r.reply.error?.code), reason, error: r.reply.error };
    } catch (error) {
      const message = (error as Error).message;
      return /REFUSED BY THE BROKER/.test(message) ? { kind: "broker-refused" } : { kind: "error", message };
    }
  };
  const refused = (o: Outcome, code: string, reason?: string) => o.kind === "manager-refused" && o.code === code && o.reason === reason && o.error?.outcome === "not-executed";
  let launcher = await open("launcher");
  const runner = await open("runner");
  const described = ["list-files", "read-file"].map((name) => launcher.service.commands.get(name));
  cell("describe: the pinned Manager serves list-files and read-file at revision 63 under manager.files.read",
    managerClusterArtifacts().document.revision === 63 && described.every((d) => d?.capability === "manager.files.read" && d?.targeted === false), described);

  const before = await call(launcher, "list-files", { cwd: project });
  cell("folder bound: a folder is not readable before a seat starts there", refused(before, "permission-denied", "outside-folder"), before);

  // ---- three seats, in three folders -----------------------------------------------------------------
  const spawnIn = async (identity: string, cwd: string) => {
    const r = await call(launcher, "spawn", { name: "filer", identity, cwd, events: false }, 60000);
    return r.kind === "answered" && await until(() => existsSync(join(fx.dir, `ready-${identity}`)));
  };
  for (const [identity, cwd] of [["worker", project], ["homer", home], ["rooted", root]] as const)
    cell(`seat: ${identity} starts and joins`, await spawnIn(identity, cwd));

  // ---- listing ---------------------------------------------------------------------------------------
  const listed = await call(launcher, "list-files", { cwd: project });
  const names = listed.kind === "answered" ? listed.data.entries.map((e: any) => e.name) : [];
  cell("list: the folder's entries in name order, dot names hidden",
    JSON.stringify(names) === JSON.stringify(["big.txt", "binary.bin", "control.txt", "huge.txt", "latin1.txt", "link-in", "link-out", "link-ssh", "many", "notes.md", "sub"]) && listed.kind === "answered" && listed.data.path === "." && listed.data.truncated === false, listed);
  const kinds: Record<string, any> = listed.kind === "answered" ? Object.fromEntries(listed.data.entries.map((e: any) => [e.name, e])) : {};
  cell("list: each entry carries its kind, a file's size and an RFC 3339 time",
    kinds["big.txt"]?.kind === "file" && kinds["big.txt"]?.size === big.length && kinds["many"]?.kind === "directory" && kinds["link-out"]?.kind === "symlink" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(kinds["notes.md"]?.modifiedAt ?? ""), kinds);
  const hidden = await call(launcher, "list-files", { cwd: project, includeHidden: true });
  cell("list: includeHidden shows .env", hidden.kind === "answered" && hidden.data.entries.some((e: any) => e.name === ".env"), hidden);
  const pages: string[] = [];
  let cursor: string | undefined, rounds = 0;
  do {
    const page = await call(launcher, "list-files", { cwd: project, path: "many", limit: 100, ...(cursor ? { cursor } : {}) });
    if (page.kind !== "answered") break;
    pages.push(...page.data.entries.map((e: any) => e.name));
    cursor = page.data.nextCursor;
    rounds++;
  } while (cursor && rounds < 10);
  cell("list: a cursor pages through 250 entries in three pages, each once",
    rounds === 3 && pages.length === 250 && new Set(pages).size === 250 && pages[0] === "f000" && pages[249] === "f249", { rounds, count: pages.length });

  // ---- reading ---------------------------------------------------------------------------------------
  const readAll = async (c: Awaited<ReturnType<typeof open>>, path: string) => {
    const chunks: Buffer[] = [];
    let offset = 0, count = 0, largest = 0, done = false;
    while (!done && count < 200) {
      const r = await call(c, "read-file", { cwd: project, path, offset });
      if (r.kind !== "answered") return { error: r };
      const bytes = Buffer.from(r.data.text, "utf8");
      chunks.push(bytes); offset += bytes.length; count++; largest = Math.max(largest, bytes.length);
      done = !r.data.truncated;
      if (r.data.size !== big.length) return { error: r.data.size };
    }
    return { bytes: Buffer.concat(chunks), count, largest };
  };
  const whole = await readAll(launcher, "big.txt");
  cell("read: a 2 MiB file reads in pages of at most 256 KiB whose SHA-256 matches the file",
    "bytes" in whole && sha(whole.bytes!) === sha(big) && whole.largest! <= 256 * KiB && whole.count! >= 8, "bytes" in whole ? { count: whole.count, largest: whole.largest } : whole);
  const env = await call(launcher, "read-file", { cwd: project, path: ".env" });
  cell("read: a .env file is readable", env.kind === "answered" && env.data.text === "API_TOKEN=fixture-token\n" && env.data.truncated === false, env);
  const linked = await call(launcher, "read-file", { cwd: project, path: "link-in" });
  cell("read: a symlink to a file inside the folder reads that file", linked.kind === "answered" && linked.data.text === "# Notes\n" && linked.data.path === "link-in", linked);
  const deep = await call(launcher, "read-file", { cwd: project, path: "./sub//deep.txt" });
  cell("read: a nested path reads, and the reply names the path as sent", deep.kind === "answered" && deep.data.text === "deep\n" && deep.data.path === "./sub//deep.txt", deep);
  const short = await call(launcher, "read-file", { cwd: project, path: "big.txt", offset: 0, length: 4 });
  cell("read: a page that would end inside a character stops before it", short.kind === "answered" && Buffer.byteLength(short.data.text) <= 4 && big.subarray(0, 4).toString("utf8").startsWith(short.data.text), short);

  // ---- refusals --------------------------------------------------------------------------------------
  const read = (cwd: string, path: string, more: Record<string, unknown> = {}) => call(launcher, "read-file", { cwd, path, ...more });
  // A refusal may quote the cwd and path the caller sent, and nothing else from this host.
  const secretFree = (o: Outcome) => o.kind === "manager-refused" && !/secret|id_ed25519|credentials|state\.json|launch-folders|\/tmp\//.test(String(o.error?.message).replace(/(path|cwd) "[^"]*"/g, ""));
  for (const [label, outcome, code, reason] of [
    ["`..` is outside the folder", await read(project, "../outside/secret.txt"), "permission-denied", "outside-folder"],
    ["an absolute path is outside the folder", await read(project, join(project, "notes.md")), "permission-denied", "outside-folder"],
    ["a symlink out of the folder is outside it", await read(project, "link-out"), "permission-denied", "outside-folder"],
    ["a symlink to another folder's .ssh is outside it", await read(project, "link-ssh"), "permission-denied", "outside-folder"],
    ["a file inside .ssh is denied", await read(home, ".ssh/id_ed25519"), "permission-denied", "denied"],
    ["a symlink into .ssh is denied", await read(home, "keys/id_ed25519"), "permission-denied", "denied"],
    ["a file inside .aws is denied", await read(home, ".aws/credentials"), "permission-denied", "denied"],
    ["a file inside .gnupg is denied", await read(home, ".gnupg/pubring.kbx"), "permission-denied", "denied"],
    ["a symlink into .cotal is denied", await read(home, "cotal-link/state.json"), "permission-denied", "denied"],
    ["the Manager's own .cotal is denied", await read(root, `.cotal/launch-folders/${a.space}.json`), "permission-denied", "denied"],
    ["listing .ssh is denied", await call(launcher, "list-files", { cwd: home, path: ".ssh" }), "permission-denied", "denied"],
    ["a file with a NUL byte is binary", await read(project, "binary.bin"), "failed-precondition", "binary"],
    ["a file with an escape character is binary", await read(project, "control.txt"), "failed-precondition", "binary"],
    ["a file that is not UTF-8 is binary", await read(project, "latin1.txt"), "failed-precondition", "binary"],
    ["a file over 16 MiB is too large", await read(project, "huge.txt"), "failed-precondition", "too-large"],
    ["a missing file is not found", await read(project, "missing.txt"), "not-found", "not-found"],
    ["a directory is not a file", await read(project, "sub"), "not-found", "not-found"],
    ["a folder no seat started in is outside", await read(never, "x.txt"), "permission-denied", "outside-folder"],
    ["a relative cwd is outside", await read("project", "notes.md"), "permission-denied", "outside-folder"],
  ] as const) cell(`refusal: ${label}`, refused(outcome, code, reason) && secretFree(outcome), outcome);
  const past = await read(project, "notes.md", { offset: 9 });
  cell("refusal: an offset past the end is a bad request", past.kind === "manager-refused" && past.code === "bad-request", past);
  const midChar = big.indexOf(Buffer.from("í")) + 1;
  const inside = await read(project, "big.txt", { offset: midChar });
  cell("refusal: an offset inside a character is a bad request", inside.kind === "manager-refused" && inside.code === "bad-request", inside);
  const atEnd = await read(project, "notes.md", { offset: 8 });
  cell("read: an offset at the end answers empty text", atEnd.kind === "answered" && atEnd.data.text === "" && atEnd.data.truncated === false, atEnd);

  // ---- who may read ----------------------------------------------------------------------------------
  cell("view: a run-only view is broker-refused", (await call(runner, "read-file", { cwd: project, path: "notes.md" })).kind === "broker-refused");
  const wrongInstance = await resolveService(launcher.nc, a.space, "manager", launcher.issued, { instanceId: other.state.instanceId, deadlineMs: 2000 })
    .then(() => "resolved", (e: Error) => /REFUSED BY THE BROKER/.test(e.message) ? "broker-refused" : e.message);
  cell("wrong instance: the owner's view is broker-refused on another Manager", wrongInstance === "broker-refused", wrongInstance);
  const foreignView = await exchange(otherToken, "launcher", iid);
  cell("wrong owner: another owner cannot obtain a view of this Manager", foreignView.status !== 200 && foreignView.body.token === undefined, foreignView);
  const otherLauncher = await open("launcher", other.state.instanceId, otherToken, otherOwner);
  const otherRead = await call(otherLauncher, "read-file", { cwd: project, path: "notes.md" });
  cell("wrong owner: another owner's Manager never started a seat in this folder", refused(otherRead, "permission-denied", "outside-folder"), otherRead);
  const fileReads = (participant.manager as any)["parts"].seatLaunch.fileReads;
  const foreign = await fileReads.read({ cwd: project, path: "notes.md" }, { owner: otherOwner, actor: "launcher", uid: mintLifecycleUid() })
    .then(() => "answered", (e: any) => `${e.code}/${e.outcome}`);
  cell("wrong owner: the Manager itself refuses a caller of another owner", foreign === "permission-denied/not-executed", foreign);

  // ---- the perf box: a 256 KiB page against the harness-sessions round trip ---------------------------
  // A page's own cost is its fixed path plus the bytes it carries, and JSON encoding, parsing and
  // decoding of 256 KiB alone outweigh a small round trip on this transport. The bar is twice the
  // harness-sessions round trip plus that in-process floor, so a pathological handler still fails.
  const p95 = (ms: number[]) => [...ms].sort((x, y) => x - y)[Math.ceil(ms.length * 0.95) - 1]!;
  const p50 = (ms: number[]) => [...ms].sort((x, y) => x - y)[Math.floor(ms.length / 2)]!;
  const sample = async (fn: () => unknown) => {
    const ms: number[] = [];
    for (let i = 0; i < 110; i++) { const t = performance.now(); await fn(); if (i >= 10) ms.push(performance.now() - t); }
    return ms;
  };
  const roundTrip = (command: string, args: Record<string, unknown>) => sample(async () => {
    const r = await invokeCommand(launcher.nc, a.space, launcher.service, command, args, { deadlineMs: 15000 });
    if (!r.reply.ok) throw new Error(`${command} did not answer: ${JSON.stringify(r.reply.error)}`);
  });
  const sessions = await roundTrip("harness-sessions", { agent: "files-probe", cwd: project });
  const pagesMs = await roundTrip("read-file", { cwd: project, path: "big.txt", offset: 0 });
  const onePage = await call(launcher, "read-file", { cwd: project, path: "big.txt", offset: 0 });
  const envelope = { v: 1, id: "perf", ok: true, data: onePage.kind === "answered" ? onePage.data : {} };
  const raw = big.subarray(0, 256 * KiB), utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const floor = await sample(() => { utf8.decode(raw); JSON.parse(new TextDecoder().decode(new TextEncoder().encode(JSON.stringify(envelope)))); });
  const budget = 2 * (p95(sessions) + p95(floor));
  console.log(`PERF harness-sessions p50=${p50(sessions).toFixed(2)}ms p95=${p95(sessions).toFixed(2)}ms; read-file 256 KiB page p50=${p50(pagesMs).toFixed(2)}ms p95=${p95(pagesMs).toFixed(2)}ms (${(p95(pagesMs) / p95(sessions)).toFixed(1)}x); in-process encode, parse and decode of one page p95=${p95(floor).toFixed(2)}ms; budget ${budget.toFixed(2)}ms (n=100 each)`);
  cell("perf: a 256 KiB page answers within twice the harness-sessions round trip plus its own serialization, at p95", p95(pagesMs) <= budget, { sessions: p95(sessions), page: p95(pagesMs), floor: p95(floor) });
  const maxPayload = launcher.nc.info!.max_payload;
  cell("payload: every reply so far fit the connection's max_payload", largestReply > 256 * KiB && largestReply < maxPayload, { largestReply, maxPayload });

  // ---- after the seats stop, and after the Manager restarts ------------------------------------------
  const despawn = async (actor: string) => {
    const seat = await call(launcher, "inspect", { name: actor });
    if (seat.kind !== "answered") return false;
    await invokeCommand(launcher.nc, a.space, launcher.service, "despawn", { graceful: true }, { deadlineMs: 30000, target: { mode: "owner", owner, actor, lifecycleUid: seat.data.lifecycleUid } }).catch(() => undefined);
    return until(async () => (await call(launcher, "inspect", { name: actor })).kind !== "answered");
  };
  cell("stop: worker stops", await despawn("worker"));
  const stopped = await read(project, "notes.md");
  cell("stopped seat: its folder is still readable", stopped.kind === "answered" && stopped.data.text === "# Notes\n", stopped);
  for (const actor of ["homer", "rooted"]) cell(`stop: ${actor} stops`, await despawn(actor));
  const recorded = JSON.parse(readFileSync(join(root, ".cotal", "launch-folders", `${a.space}.json`), "utf8"));
  cell("record: the Manager keeps the three canonical launch folders for its own instance",
    recorded.instanceId === iid && JSON.stringify(recorded.folders) === JSON.stringify([project, home, root].map((d) => realpathSync(d))), recorded);
  await participant.manager.stop();
  // A smaller broker bound, so a page is a quarter of it rather than 256 KiB.
  await fx.reloadBroker({ maxPayload: 512 * KiB });
  participant = await startParticipant();
  launcher = await open("launcher");
  const restarted = await read(project, "notes.md");
  cell("restart: a stopped seat's folder is still readable after the Manager restarts", restarted.kind === "answered" && restarted.data.text === "# Notes\n", restarted);
  cell("restart: a folder no seat started in is still refused", refused(await read(never, "x.txt"), "permission-denied", "outside-folder"));
  largestReply = 0;
  const smaller = await readAll(launcher, "big.txt");
  const smallerPayload = launcher.nc.info!.max_payload;
  cell("payload: on a 512 KiB broker each page carries at most a quarter of max_payload, and the file still hashes",
    smallerPayload === 512 * KiB && "bytes" in smaller && sha(smaller.bytes!) === sha(big) && smaller.largest! <= 128 * KiB && smaller.largest! > 64 * KiB,
    "bytes" in smaller ? { smallerPayload, count: smaller.count, largest: smaller.largest } : smaller);
  cell("payload: every reply fit the smaller max_payload", largestReply > 0 && largestReply < smallerPayload, { largestReply, smallerPayload });
} catch (error) {
  failed++; console.log(`FAIL fixture: ${(error as Error).stack}`);
} finally {
  for (const nc of callers) await nc.close().catch(() => {});
  try {
    await participant?.manager.stop({ withAgents: true }); await other?.manager.stop({ withAgents: true }); await control?.manager.stop();
  } finally {
    try { await service?.close(); } finally { await delivery?.stop(); await fx.close(); await new Promise<void>((r) => idp.close(() => r())); }
  }
}
console.log(`file reads: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
