/**
 * SESSION LEDGER, host-local Manager: the exchange decides a session's holder from the grant the
 * serving Manager signed, once that Manager's service status declares its session signing anchors.
 * It runs the REAL CLI auth-service daemon (self-re-exec'd, as remote-exchange.smoke.ts does), a REAL
 * broker and a REAL Better Auth IdP with two subjects, which give two distinct derived owners.
 *
 * The CLI composition passes `localManager: () => loadManagerInstanceIdentity(root, space)`. The
 * hosted composition passes none, so session-ledger-isolation.smoke.ts cannot express these cells.
 * On the host-local branch the Manager gate ties the instance to no owner, so the session row alone
 * cannot say who holds a session: every ledger writer in the space can rewrite its holder.
 *
 *   L1 a status that declares no anchors is served on the row alone: owner A redeems its session.
 *   V1 positive control, anchors declared: owner A redeems with the grant the Manager signed.
 *   V5 the same row and holder with a grant-shaped object the Manager did not sign is refused.
 *   V2 the row's holder rewritten to owner B: B is refused with A's signed grant.
 *   V3 B is refused with that grant altered to name B.
 *   V4 B is refused with a grant naming B that a key outside the status signed, the row's stored
 *      signature rewritten to match.
 *   N1 a row stored under the instance-scoped key is read, and owner A redeems its session.
 *   N2 with a row under the instance-scoped key, a row planted under the bare key for the same
 *      session is not read: B is refused, although the same plant alone admits B.
 *   N3 a tombstoned instance-scoped key counts as present: the bare-key plant is still not read.
 *   N4 a row under an instance-scoped key that names another serving instance is refused.
 *
 * The row is written and rewritten through openAuthorityClient with a ">" publish grant: the cells
 * hold against a writer that can change every field of the row.
 *
 * Run: pnpm smoke:session-ledger-local   (pnpm build first; needs nats-server + node on PATH)
 */
import { SMOKE_BROKER_TOKEN, teardownOnSignal, privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

const SUBCOMMAND = process.argv[2] ?? "";
if (SUBCOMMAND === "auth-service") {
  await import("@cotal-ai/auth");
  const { registry } = await import("@cotal-ai/core");
  type Command = import("@cotal-ai/core").Command;
  const rest = process.argv.slice(3);
  const values: Record<string, string | boolean | undefined> = {};
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) { values[key] = next; i++; }
      else values[key] = true;
    } else positionals.push(a);
  }
  const cmd = registry.all<Command>("command").find((c) => c.name === SUBCOMMAND);
  if (!cmd) { console.error(`self-dispatch: command "${SUBCOMMAND}" is not registered`); process.exit(1); }
  try {
    await cmd.run({ values, positionals, raw: rest });
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
  }
}

type ChildProcess = import("node:child_process").ChildProcess;

const { spawn } = await import("node:child_process");
const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { createServer } = await import("node:http");
type AddressInfo = import("node:net").AddressInfo;

const home = mkdtempSync(join(tmpdir(), "cotal-sll-home-"));
process.env.COTAL_HOME = home;
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}sll-root-`));

const childEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(childEnv)) if (key.startsWith("COTAL_")) delete childEnv[key];
childEnv.COTAL_HOME = home;

const { betterAuth } = await import("better-auth");
const { memoryAdapter } = await import("better-auth/adapters/memory");
const { jwt } = await import("better-auth/plugins/jwt");
const { deviceAuthorization } = await import("better-auth/plugins/device-authorization");
const { bearer: baBearer } = await import("better-auth/plugins/bearer");
const { toNodeHandler } = await import("better-auth/node");

const { createSpaceAuth, epAuthBucket, isReachable, mintCreds, newIdentity, recordSpecKey, recordStatusKey, recordsBucket, RECORD_KINDS,
  serverConfig, setupSpaceStreams, standaloneConnectOpts, mintLifecycleUid, mintSessionId, sessionLedgerKey, sessionLedgerKeyAt, sessionsBucket,
  generationAnchor, mintSessionGrant, newArtifactSigner } =
  await import("@cotal-ai/core");
type SessionLedgerRow = import("@cotal-ai/core").SessionLedgerRow;
const { Kvm } = await import("@nats-io/kv");
const { connect } = await import("@nats-io/transport-node");
const { authDir, createManagerInstanceIdentity, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
const { deriveOwnerForIdpSubject, establishIdpSession, fetchIdpJwt, grantActor, loadAuthServiceInfo, loadOwnerSecret, cotalAuthProvider } = await import("@cotal-ai/auth");
type DeviceLoginPrompt = import("@cotal-ai/auth").DeviceLoginPrompt;
const { openAuthorityClient } = await import("../../auth/dist/authority-client.js");
const { pickFreePort } = await import("./_free-port.js");
const { approveDevice } = await import("./_device-approval.js");

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PORT = await pickFreePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = `sll-${Math.floor(Math.random() * 1e6)}`;
const CLIENT_ID = "cotal-cli";
const SELF = import.meta.filename;
const dir = userAuthStateDir(root, SPACE);
const store = workspaceSecretStore(root);

type Reply = { status: number; body: Record<string, unknown> };
async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

let broker: ChildProcess | undefined;
let authChild: ChildProcess | undefined;
let jsDir: string | undefined;
let rowWriter: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
const loginDirs: string[] = [];
const idpSrv = createServer((req, res) => handler!(req, res));
let handler: ReturnType<typeof toNodeHandler> | undefined;

try {
  console.log("A) broker + IdP + CLI auth service, one host-local Manager");
  const auth = await createSpaceAuth(SPACE);
  saveSpaceAuth(authDir(root), auth);

  await new Promise<void>((r) => idpSrv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(idpSrv.address() as AddressInfo).port}`;
  const base = `${origin}/api/auth`;
  const ba = betterAuth({
    baseURL: origin,
    secret: "smoke-only-better-auth-secret-0123456789",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({ jwt: { issuer: origin, audience: origin } }),
      deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === CLIENT_ID }),
      baBearer(),
    ],
  });
  handler = toNodeHandler(ba);

  const prepared = await cotalAuthProvider.prepareServer({
    store, space: SPACE, operatorSeed: auth.operator.seed,
    account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    dir, idpUrl: base,
  });
  jsDir = mkdtempSync(join(tmpdir(), "cotal-sll-js-"));
  writeFileSync(
    join(root, "server.conf"),
    serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: jsDir, extraAccounts: prepared.extraAccounts }),
  );
  broker = spawn("nats-server", ["-c", join(root, "server.conf")], { stdio: "ignore" });
  teardownOnSignal(broker);
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(SERVER); if (!up) await wait(200); }
  check("user-auth broker is reachable", up);
  await setupSpaceStreams({ servers: SERVER, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  // The host-local Manager: a registered, open gate whose principal is `local.<serve id>`, and the
  // same instance persisted as this root's identity, which the daemon re-reads per selection.
  const localManagerInstanceId = mintLifecycleUid();
  const localServe = newIdentity();
  const LOCAL_EPOCH = 1;
  const executorCreds = () => mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: localManagerInstanceId } });
  let specRevision = 0;
  /** The Manager's own status write at its epoch, through its one-shot executor credential. */
  const putStatus = async (extra: Record<string, unknown>) => {
    const nc = await connect({ servers: SERVER, ...standaloneConnectOpts({ creds: await executorCreds(), tls: false }) });
    try {
      const records = await new Kvm(nc).open(recordsBucket(SPACE));
      await records.put(recordStatusKey(RECORD_KINDS.svc, ["manager", localManagerInstanceId]), new TextEncoder().encode(JSON.stringify({ epoch: LOCAL_EPOCH, state: "ready", observedSpecRevision: specRevision, ...extra })));
    } finally {
      await nc.drain();
    }
  };
  {
    const nc = await connect({ servers: SERVER, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: localManagerInstanceId } }), tls: false }) });
    try {
      const kvm = new Kvm(nc);
      const records = await kvm.open(recordsBucket(SPACE));
      const authKv = await kvm.open(epAuthBucket(SPACE));
      const revision = await records.put(recordSpecKey(RECORD_KINDS.svc, ["manager", localManagerInstanceId]), new TextEncoder().encode(JSON.stringify({ endpoint: "manager", owner: "local", clusterDigests: [`sha256:${"a".repeat(64)}`], protocol: { v: 1 } })));
      specRevision = revision;
      await authKv.put(`epgate.manager.${localManagerInstanceId}`, new TextEncoder().encode(JSON.stringify({ state: "open", generation: 1, processEpoch: LOCAL_EPOCH, registrationRevision: revision, nameAuthorityRevision: 0, principal: `local.${localServe.id}` })));
    } finally {
      await nc.drain();
    }
  }
  await putStatus({});
  createManagerInstanceIdentity(root, SPACE, () => ({ instanceId: localManagerInstanceId, serveIdentity: localServe }));

  authChild = spawn(
    process.execPath,
    [...process.execArgv, SELF, "auth-service", "--space", SPACE, "--server", SERVER],
    { cwd: root, env: childEnv, stdio: "ignore" },
  );
  let info: ReturnType<typeof loadAuthServiceInfo>;
  {
    const end = Date.now() + 20000;
    for (;;) {
      info = loadAuthServiceInfo(dir);
      if (info) { try { const r = await fetch(`${info.url}/health`); if (r.ok) break; } catch { /* not bound */ } }
      if (Date.now() > end) throw new Error("auth service did not become ready");
      await wait(150);
    }
  }
  const LOOPBACK = info!.url;
  const capHdr = { authorization: `Bearer ${info!.cap}` };

  console.log("B) two IdP subjects, two owners, one `cli` grant each");
  const ownerSecret = (await loadOwnerSecret(store, SPACE))!;
  const login = async (email: string) => {
    const signup = await ba.api.signUpEmail({ body: { email, password: "correct-horse-battery", name: email }, returnHeaders: true });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0];
    const loginDir = mkdtempSync(join(tmpdir(), "cotal-sll-idp-"));
    loginDirs.push(loginDir);
    const { session, sub } = await establishIdpSession({
      dir: loginDir, idpUrl: base, clientId: CLIENT_ID,
      onPrompt: (p: DeviceLoginPrompt) => approveDevice({ base, cookie, origin }, p.userCode),
    });
    const owner = deriveOwnerForIdpSubject(ownerSecret, origin, sub);
    const lifecycleUid = mintLifecycleUid();
    grantActor(dir, { owner, actor: "cli", lifecycleUid, scope: ["spawn", "supervise"], allowSubscribe: [], allowPublish: [] });
    return { sub, owner, lifecycleUid, idpToken: await fetchIdpJwt(base, session.token) };
  };
  const A = await login("owner-a@example.test");
  const B = await login("owner-b@example.test");
  check("the two IdP subjects derive two distinct owners", A.sub !== B.sub && A.owner !== B.owner, { a: A.owner, b: B.owner });

  console.log("C) a host-local Manager session: the holder is whom the signed grant names");
  rowWriter = await openAuthorityClient({
    server: SERVER, space: SPACE, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: `session-ledger-local:${SPACE}`, grants: (id: string) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {},
  });
  const ledger = await new Kvm(rowWriter.nc).open(sessionsBucket(SPACE));
  const sessionId = mintSessionId();
  const key = sessionLedgerKey(sessionId);
  // The Manager's session signing key, and the grant it signs for owner A.
  const managerKey = newArtifactSigner();
  const KEY_ID = "mgr-sessions-local";
  const anchorOf = (publicKey: string) => generationAnchor({ keyId: KEY_ID, publicKey, owner: "manager", roles: ["sessions"], scope: { sessions: ["manager"] }, now: Date.now(), ttlMs: 300_000 });
  const grantFor = (who: { owner: string; lifecycleUid: string }, keyPair: { sign(input: Uint8Array): Uint8Array }) => mintSessionGrant({
    space: SPACE, endpoint: "manager", sessionId, holder: { id: `${who.owner}.cli`, lifecycleUid: who.lifecycleUid, processEpoch: 0 },
    serving: { instanceId: localManagerInstanceId, epoch: LOCAL_EPOCH }, ttlMs: 300_000, issuerKeyId: KEY_ID,
  }, keyPair);
  const grantA = grantFor(A, managerKey);
  const row: SessionLedgerRow = {
    sessionId, endpoint: "manager", serving: { instanceId: localManagerInstanceId, epoch: LOCAL_EPOCH },
    holder: { principal: `${A.owner}.cli`, lifecycleUid: A.lifecycleUid },
    grantSig: grantA.sig, credCaller: `synthetic-caller-${sessionId}`, credServing: `synthetic-serving-${sessionId}`,
    revoked: { caller: false, serving: false }, state: "active", exp: grantA.exp,
  };
  await ledger.create(key, JSON.stringify(row));
  const written = await ledger.get(key);
  check("the live row served by the host-local Manager is stored with owner A as holder",
    written?.json<SessionLedgerRow>().holder.principal === `${A.owner}.cli`);
  const rewrite = async (next: SessionLedgerRow) => ledger.update(key, JSON.stringify(next), (await ledger.get(key))!.revision);
  const redeem = (who: { idpToken: string }, sessionGrant: unknown) =>
    post(`${LOOPBACK}/exchange`, { idpToken: who.idpToken, actor: "cli", view: "session-caller", sessionGrant }, capHdr);
  const redeemed = (r: Reply) => r.status === 200 && typeof r.body.token === "string";
  /** Refused by the session decision itself, not by a limit or a malformed request. */
  const refused = (r: Reply, why: RegExp) => r.status === 401 && r.body.token === undefined && why.test(String(r.body.error));
  const seen = (r: Reply) => ({ status: r.status, error: r.body.error });

  const legacy = await redeem(A, grantA);
  check("L1 a status that declares no anchors is served on the row alone: owner A redeems its session", redeemed(legacy), seen(legacy));

  await putStatus({ sessionAnchors: [anchorOf(managerKey.publicKey)] });
  const control = await redeem(A, grantA);
  check("V1 positive control, anchors declared: owner A redeems with the grant the Manager signed", redeemed(control), seen(control));

  const unsigned = await redeem(A, { sessionId, endpoint: "manager", serving: { epoch: LOCAL_EPOCH }, sig: grantA.sig });
  check("V5 once anchors are declared, a grant-shaped object the Manager did not sign is refused for the row's own holder",
    refused(unsigned, /session grant|not a session grant/), seen(unsigned));

  const heldByB = { ...row, holder: { principal: `${B.owner}.cli`, lifecycleUid: B.lifecycleUid } };
  await rewrite(heldByB);
  const withOwnersGrant = await redeem(B, grantA);
  check("V2 the row's holder rewritten to owner B: B is refused with A's signed grant",
    refused(withOwnersGrant, /the session grant names another holder/), seen(withOwnersGrant));

  const altered = await redeem(B, { ...grantA, holder: { ...grantA.holder, id: `${B.owner}.cli`, lifecycleUid: B.lifecycleUid } });
  check("V3 B is refused with that grant altered to name B", refused(altered, /signature/i), seen(altered));

  const strangerKey = newArtifactSigner();
  const forged = grantFor(B, strangerKey);
  await rewrite({ ...heldByB, grantSig: forged.sig });
  const withForged = await redeem(B, forged);
  check("V4 B is refused with a grant naming B that a key outside the status signed, the row's signature rewritten to match",
    refused(withForged, /signature/i), seen(withForged));

  console.log("D) the instance-scoped key: it is read first, and a row under the bare key is not read beside it");
  /** A session of this Manager, its grant signed by the Manager's own key, and the row for it. */
  const session = (who: { owner: string; lifecycleUid: string }, serving = localManagerInstanceId) => {
    const id = mintSessionId();
    const grant = mintSessionGrant({
      space: SPACE, endpoint: "manager", sessionId: id, holder: { id: `${who.owner}.cli`, lifecycleUid: who.lifecycleUid, processEpoch: 0 },
      serving: { instanceId: localManagerInstanceId, epoch: LOCAL_EPOCH }, ttlMs: 300_000, issuerKeyId: KEY_ID,
    }, managerKey);
    const stored: SessionLedgerRow = {
      sessionId: id, endpoint: "manager", serving: { instanceId: serving, epoch: LOCAL_EPOCH },
      holder: { principal: `${who.owner}.cli`, lifecycleUid: who.lifecycleUid },
      grantSig: grant.sig, credCaller: `synthetic-caller-${id}`, credServing: `synthetic-serving-${id}`,
      revoked: { caller: false, serving: false }, state: "active", exp: grant.exp,
    };
    return { id, grant, row: stored };
  };

  const scoped = session(A);
  await ledger.create(sessionLedgerKeyAt(localManagerInstanceId, scoped.id), JSON.stringify(scoped.row));
  const onScoped = await redeem(A, scoped.grant);
  check("N1 a row stored under the instance-scoped key is read, and owner A redeems its session", redeemed(onScoped), seen(onScoped));

  // The plant: a row this Manager could have written for the same session, naming B, with B's own
  // signed grant. It is redeemable on its own, so ignoring it is a decision and not an accident.
  const planted = session(B);
  const plantKey = sessionLedgerKey(planted.id);
  await ledger.create(plantKey, JSON.stringify(planted.row));
  const plantAlone = await redeem(B, planted.grant);
  check("N2 positive control: with no instance-scoped row, the bare-key plant admits owner B", redeemed(plantAlone), seen(plantAlone));
  const heldByA = { ...planted.row, holder: { principal: `${A.owner}.cli`, lifecycleUid: A.lifecycleUid } };
  await ledger.create(sessionLedgerKeyAt(localManagerInstanceId, planted.id), JSON.stringify(heldByA));
  const beside = await redeem(B, planted.grant);
  check("N2 with an instance-scoped row for that session, the bare-key plant is not read: B is refused",
    refused(beside, /was issued to|names another holder/), seen(beside));

  await ledger.delete(sessionLedgerKeyAt(localManagerInstanceId, planted.id));
  const afterTombstone = await redeem(B, planted.grant);
  check("N3 a tombstoned instance-scoped key counts as present: the bare-key plant is still not read",
    refused(afterTombstone, /deleted|no session row/), seen(afterTombstone));

  const elsewhere = session(A, mintLifecycleUid());
  await ledger.create(sessionLedgerKeyAt(localManagerInstanceId, elsewhere.id), JSON.stringify(elsewhere.row));
  const mismatched = await redeem(A, elsewhere.grant);
  check("N4 a row under an instance-scoped key that names another serving instance is refused",
    refused(mismatched, /another serving instance|names another session/), seen(mismatched));
} finally {
  await rowWriter?.close();
  authChild?.kill("SIGKILL");
  broker?.kill("SIGKILL");
  idpSrv.close();
  await wait(200);
  for (const d of [home, root, jsDir, ...loginDirs]) if (d) rmSync(d, { recursive: true, force: true });
}

const EXPECTED = 14;
console.log(`\nsession-ledger-local smoke: ${pass} passed, ${fail} failed`);
if (pass + fail !== EXPECTED) {
  console.log(`  ✗ FAIL: expected ${EXPECTED} cells, ran ${pass + fail} - a cell was added or silently skipped`);
  process.exit(1);
}
process.exit(fail === 0 ? 0 : 1);
