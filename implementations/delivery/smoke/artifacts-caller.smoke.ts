/**
 * A files command runs only for the member that published it, by the broker's own statement (SPEC 13.2),
 * against a real nats-server with real credentials and the shipped daemon:
 *  - a broker that never loaded the space's request account refuses the start with the restart that helps,
 *    and serves after it;
 *  - minted agents call on both request rails, with the credentials and subjects they always had, and the
 *    daemon gets each request with its publisher stated;
 *  - a statement a caller writes itself is replaced by the broker's;
 *  - a request without the broker's statement, or with one that names somebody else, has no effect and gets no
 *    reply, while the same request with the right statement runs. A trusted test client inside the request
 *    account publishes these, since no member can;
 *  - no member can read or reach the requests of another, and the daemon's request credential only reads;
 *  - an ended lifecycle is refused, a takeover ends the request credential before it, and a call while no
 *    daemon serves is answered at once;
 *  - a daemon of a release before this still gets the requests.
 *
 * `smoke:artifacts-signed-in` covers callers the sign-in service admits, on a broker that takes new accounts
 * while it runs.
 *
 * Run: pnpm smoke:artifacts-caller   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, headers, Match, PermissionViolationError, type Msg, type MsgHdrs, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, ARTIFACTS_PIN_COMMAND, CotalEndpoint, DEV_OWNER, REQUEST_INFO_HEADER,
  composeSpaceAuth, confirmAttach, createBrokerAuth, createSpaceAccountAuth, deprovisionAgent, epCallerReplyFilter, idFromCreds, invokeCommand, isReachable, listArtifacts,
  mintAcceptedToken, mintConnectionEvictorCreds, mintCreds, mintGeneration, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, pinArtifact, provisionAgentDurables, putArtifact,
  requestImportsFault, resolveService, serverConfig, setupSpaceStreams, spacePrefix, statedPublisher, withIssuerSession, type EpCaller, type IssuedCaller, type SecretStore,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, DAEMON_ENDPOINT_REQUEST_CREDS_KIND, bootstrapDaemonEndpoint, connectionEvictorCredsKey, daemonEndpointKey, deliveryCredsKey,
  membershipObserverCredsKey, membershipRwCredsKey, readRequestAccount,
} from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 35;
const { check, finish, passed, failed } = createSuite();

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; !done(); await wait(20)) if (Date.now() > end) return false;
  return true;
}
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error & { code?: string; outcome?: string }) => `${e.code ?? "-"}/${e.outcome ?? "-"}: ${e.message}`);

// What the daemon logs about the requests it refused goes to the console; the suite reads it there.
const refusedLines: string[] = [];
for (const stream of ["log", "error"] as const) {
  const print = console[stream].bind(console);
  console[stream] = (...args: unknown[]) => { if (String(args[0]).includes("was refused without a reply")) refusedLines.push(String(args[0])); print(...args); };
}

const port = await pickFreePort(), servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-caller");
const space = `artcaller-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
let release: (() => Promise<void> | void) | undefined;
let nats: ReturnType<typeof spawn> | undefined;
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [], conns: NatsConnection[] = [];

/** Start the broker on the space's saved claims, with these accounts beside the data account. */
async function startBroker(extraAccounts: { pub: string; jwt: string }[]): Promise<void> {
  if (nats) { const gone = new Promise((r) => nats!.once("exit", r)); await release?.(); await gone; }
  writeFileSync(join(dir, "server.conf"), serverConfig(broker, [{ ...account, account: auth.account }], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts }));
  nats = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  release = teardownOnSignal(nats, dir);
  for (let i = 0; i < 50; i++) { if (await isReachable(servers)) return; await wait(200); }
  throw new Error(`nats-server did not come up on ${port}`);
}
interface Raw { nc: NatsConnection; refused: { operation: string; subject: string }[] }
/** A raw connection on `creds` that collects what the broker refuses it. */
async function dial(creds: string): Promise<Raw> {
  const nc = await connect({ servers, authenticator: credsAuthenticator(enc(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}`, reconnect: false });
  const raw: Raw = { nc, refused: [] };
  conns.push(nc);
  void (async () => {
    for await (const s of nc.status()) if (s.type === "error" && s.error instanceof PermissionViolationError) raw.refused.push({ operation: s.error.operation, subject: s.error.subject });
  })().catch(() => {});
  return raw;
}
const refusedSubscription = async (raw: Raw, subject: string): Promise<boolean> => {
  raw.nc.subscribe(subject, { callback: () => {} });
  await raw.nc.flush();
  return until(() => raw.refused.some((r) => r.operation === "subscription" && r.subject === subject), 3000);
};
const refusedPublish = async (raw: Raw, subject: string): Promise<boolean> => {
  raw.nc.publish(subject, enc("{}"));
  await raw.nc.flush();
  return until(() => raw.refused.some((r) => r.operation === "publish" && r.subject === subject), 3000);
};

try {
  await startBroker([]);
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  let gen = 0;
  const startDaemon = async () => {
    handle = await startDeliveryService({
      context: { accountPublicKey: auth.account.pub, lifecycleUid: `artcaller-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(dir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
  };
  const serve = () => bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  // ---- a broker that never loaded the request account ----
  await startDaemon();
  const unknown = await refusal(serve());
  const requests = await readRequestAccount(store, space);
  check("a broker that does not know the space's request account refuses the start and names the restart",
    /does not know the request account of space/.test(unknown) && /`cotal down`, then `cotal up`/.test(unknown), unknown);
  check("the account and its imports are saved for that restart", requests !== undefined && requestImportsFault(auth.account.jwt, requests) === undefined);
  await handle!.close();
  await startBroker([{ pub: requests!.account.pub, jwt: requests!.account.jwt }]);
  await startDaemon();
  const served = await refusal(serve());
  check("after the restart the endpoint is served", served === "ok", served);

  // ---- the space's members, as they were before ----
  const provisionerId = newIdentity();
  const provisionerEp = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, provisionerId, "provisioner"), channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();
  const channel = "work.caller";
  const agentOf = async (actor: string) => {
    const uid = mintLifecycleUid(), principal = { owner: DEV_OWNER, actor }, id = newIdentity();
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const creds = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return { ep, creds, caller: { owner: DEV_OWNER, actor, uid } satisfies EpCaller };
  };
  const alice = await agentOf("alice"), bob = await agentOf("bob");
  const attach = async (name: string) => {
    const bytes = randomBytes(300), digest = sha(bytes);
    await putArtifact(alice.ep, bytes, { name, mediaType: "application/octet-stream" });
    const post = await alice.ep.multicastWithAck(name, { channel, parts: [{ kind: "artifact", name, mediaType: "application/octet-stream", digest, size: bytes.byteLength }] });
    await confirmAttach(alice.ep, { digest, channel, seq: post.seq });
    return digest;
  };
  const pinned = async (digest: string) => (await listArtifacts(alice.ep, { channel })).rows.find((r) => r.digest === digest)?.pinned;

  // A trusted client in the request account. It sees each request as the daemon gets it, and publishes there.
  const testClient = async (): Promise<Raw> => {
    const user = createUser();
    const jwt = await encodeUser("test-client", user, fromPublic(requests!.account.pub), { pub: { allow: [">"] }, sub: { allow: [">"] } }, { signer: fromSeed(enc(requests!.account.signingSeed)) });
    return dial(dec(fmtCreds(jwt, user)));
  };
  // Its issue second has to be later than the one the start retired its readers at.
  await wait(1100);
  const inside = await testClient();
  const seen: Msg[] = [];
  inside.nc.subscribe(`${spacePrefix(space)}.ep.>`, { callback: (_e, m) => { seen.push(m); } });
  await inside.nc.flush();
  const lastOf = (command: string) => seen.filter((m) => m.subject.includes(`.${ARTIFACTS_ENDPOINT}.`) && m.subject.includes(`.${command}.`)).at(-1);

  // ---- who the daemon is told published a request ----
  const kept = await attach("kept.bin");
  await pinArtifact(alice.ep, { digest: kept, channel });
  const pin = lastOf(ARTIFACTS_PIN_COMMAND)!;
  check("a minted agent's request arrives with its principal stated", JSON.stringify(statedPublisher(pin.headers, auth.account.pub)) === JSON.stringify({ principal: `${DEV_OWNER}.alice` }), pin.headers?.get(REQUEST_INFO_HEADER));
  check("and it runs", (await pinned(kept)) === true);
  const bobs = await listArtifacts(bob.ep, { channel });
  check("another agent's request states that one", JSON.stringify(statedPublisher(lastOf(ARTIFACTS_LIST_COMMAND)!.headers, auth.account.pub)) === JSON.stringify({ principal: `${DEV_OWNER}.bob` }) && bobs.rows.length === 1, bobs);
  {
    // The same agent on a credential with an issued generation, which calls on the versioned rail.
    const uid = mintLifecycleUid(), principal = { owner: DEV_OWNER, actor: "carol" };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 3600), acceptedToken: mintAcceptedToken() };
    const caller: IssuedCaller = { ...principal, uid, generation: issued.generation };
    const creds = await withIssuerSession({ servers, space, auth, tls: false }, (session) => mintCreds(auth, newIdentity(), "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [],
      capabilities: [ARTIFACTS_CAPABILITY], issued, expiresInSeconds: 600, issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] } }));
    const { nc } = await dial(creds);
    const target = await resolveService(nc, space, ARTIFACTS_ENDPOINT, caller, { deadlineMs: 10_000 });
    const { reply } = await invokeCommand(nc, space, target, ARTIFACTS_LIST_COMMAND, { channel }, { deadlineMs: 10_000 });
    const got = lastOf(ARTIFACTS_LIST_COMMAND)!;
    check("an agent on the versioned rail is served there, with its principal stated",
      reply.ok && got.subject.startsWith(`${spacePrefix(space)}.ep.v1.`) && JSON.stringify(statedPublisher(got.headers, auth.account.pub)) === JSON.stringify({ principal: `${DEV_OWNER}.carol` }), { reply, subject: got.subject });
  }

  // ---- requests built by hand: the captured pin with another file and a fresh id ----
  const digest = await attach("target.bin");
  const aliceRaw = await dial(alice.creds);
  const replies: Msg[] = [];
  aliceRaw.nc.subscribe(epCallerReplyFilter(space, alice.caller), { callback: (_e, m) => { replies.push(m); } });
  await aliceRaw.nc.flush();
  const body = (file: string) => {
    const env = JSON.parse(dec(pin.data)) as { id: string; args: { digest: string } };
    return enc(JSON.stringify({ ...env, id: randomUUID().replace(/-/g, ""), args: { ...env.args, digest: file } }));
  };
  const statement = JSON.parse(pin.headers!.get(REQUEST_INFO_HEADER)) as Record<string, unknown>;
  const withHeader = (...values: [string, unknown][]): MsgHdrs => { const h = headers(); for (const [name, value] of values) h.append(name, JSON.stringify(value), Match.Exact); return h; };
  const asBob = { ...statement, user: idFromCreds(bob.creds), tags: [`principal:${DEV_OWNER}.bob`] };

  // A caller that writes the statement itself: the broker's is the one that counts.
  for (const [what, h] of [
    ["one statement of its own", withHeader([REQUEST_INFO_HEADER, asBob])],
    ["two statements of its own", withHeader([REQUEST_INFO_HEADER, asBob], [REQUEST_INFO_HEADER, asBob])],
  ] as const) {
    const file = await attach("own.bin"), before = replies.length;
    aliceRaw.nc.publish(pin.subject, body(file), { headers: h });
    const answered = await until(() => replies.length > before);
    const got = lastOf(ARTIFACTS_PIN_COMMAND)!;
    check(`a request with ${what} arrives with the broker's alone, and runs for the agent that sent it`,
      answered && JSON.stringify(statedPublisher(got.headers, auth.account.pub)) === JSON.stringify({ principal: `${DEV_OWNER}.alice` }) && (await pinned(file)) === true, got.headers?.values(REQUEST_INFO_HEADER));
  }
  {
    const file = await attach("spelled.bin");
    aliceRaw.nc.publish(pin.subject, body(file), { headers: withHeader(["nats-request-info", asBob]) });
    await aliceRaw.nc.flush();
    await wait(700);
    const principal = statedPublisher(lastOf(ARTIFACTS_PIN_COMMAND)!.headers, auth.account.pub);
    check("one in another spelling never counts as the broker's", !("principal" in principal) || principal.principal === `${DEV_OWNER}.alice`, principal);
  }

  // Every statement but the right one: no effect, no reply.
  const publishInside = async (h: MsgHdrs | undefined, subject = pin.subject) => {
    const before = replies.length;
    inside.nc.publish(subject, body(digest), h ? { headers: h } : {});
    await inside.nc.flush();
    return () => replies.length > before;
  };
  const wrong: [string, MsgHdrs | undefined][] = [
    ["no statement", undefined],
    ["a statement of a server publication", withHeader([REQUEST_INFO_HEADER, { ...statement, kind: "JetStream" }])],
    ["a statement of an account publication", withHeader([REQUEST_INFO_HEADER, { ...statement, kind: "Account" }])],
    ["a statement without a kind", withHeader([REQUEST_INFO_HEADER, { ...statement, kind: undefined }])],
    ["a statement of another account", withHeader([REQUEST_INFO_HEADER, { ...statement, acc: requests!.account.pub }])],
    ["a statement of an earlier import", withHeader([REQUEST_INFO_HEADER, { ...statement, svc: "ELSEWHERE" }])],
    ["another member's statement", withHeader([REQUEST_INFO_HEADER, asBob])],
    ["a statement without a principal", withHeader([REQUEST_INFO_HEADER, { ...statement, tags: [] }])],
    ["two principals in one statement", withHeader([REQUEST_INFO_HEADER, { ...statement, tags: [`principal:${DEV_OWNER}.alice`, `principal:${DEV_OWNER}.bob`] }])],
    ["the right statement twice", withHeader([REQUEST_INFO_HEADER, statement], [REQUEST_INFO_HEADER, statement])],
  ];
  for (const [what, h] of wrong) {
    const answered = await publishInside(h);
    await wait(400);
    check(`${what}: no reply`, !answered());
  }
  check("and none of them had an effect", (await pinned(digest)) === false);
  check("the daemon logs that it refused such requests, one line a minute, without their content",
    refusedLines.length === 1 && refusedLines[0]!.includes(`${ARTIFACTS_ENDPOINT}.${ARTIFACTS_PIN_COMMAND}`) && !refusedLines[0]!.includes(digest.slice(7)) && !refusedLines[0]!.includes("alice"), refusedLines);
  {
    const answered = await publishInside(withHeader([REQUEST_INFO_HEADER, statement]));
    const ok = await until(answered);
    check("the same request with the right statement is answered and runs", ok && (await pinned(digest)) === true, replies.at(-1) && dec(replies.at(-1)!.data));
  }

  // ---- what a member and the daemon's own credential may reach ----
  const classRows = `${spacePrefix(space)}.ep.one.${ARTIFACTS_ENDPOINT}.>`;
  check("an agent cannot subscribe to the requests", await refusedSubscription(aliceRaw, classRows), aliceRaw.refused);
  check("an agent cannot publish a request in another agent's name", await refusedPublish(aliceRaw, pin.subject.replace(".alice.", ".bob.")), aliceRaw.refused);
  const readerCreds = (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_REQUEST_CREDS_KIND)))!;
  const reader = await dial(readerCreds);
  check("the daemon's request credential publishes nothing", await refusedPublish(reader, pin.subject) && await refusedPublish(reader, replies.at(-1)!.subject), reader.refused);
  check("and it reads nothing but this instance's requests", await refusedSubscription(reader, `${spacePrefix(space)}.>`) && await refusedSubscription(reader, `${spacePrefix(space)}.ep.one.manager.>`), reader.refused);

  // ---- an ended lifecycle ----
  await deprovisionAgent({ servers, space, targetId: `${DEV_OWNER}.bob`, lifecycleUid: bob.caller.uid,
    creds: await mintCreds(auth, newIdentity(), "deprovisioner", { deprovisionTarget: { principal: `${DEV_OWNER}.bob`, lifecycleUid: bob.caller.uid } }) });
  const ended = (await bob.ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PIN_COMMAND, { digest, channel })).reply;
  check("a credential of an ended lifecycle is stated by the broker and refused by the daemon", !ended.ok && ended.error?.code === "permission-denied" && ended.error.outcome === "not-executed", ended);

  // ---- a takeover ends the credential before it ----
  const old = reader.nc.closed();
  const again = await refusal(serve());
  const closed = await Promise.race([old.then(() => true), wait(5000).then(() => false)]);
  const redial = await refusal(dial(readerCreds));
  check("a new registration closes a connection on the earlier request credential, and the broker takes it no more", again === "ok" && closed && redial !== "ok", { again, closed, redial });
  check("and the endpoint keeps serving", (await listArtifacts(alice.ep, { channel })).rows.length === 5);

  // ---- no daemon ----
  await handle!.close();
  handle = undefined;
  const startedAt = Date.now();
  const nobody = await refusal(alice.ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, { channel }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  check("a call while no daemon serves is answered at once, as not executed", /not-executed/.test(nobody) && Date.now() - startedAt < 3000, { nobody, ms: Date.now() - startedAt });
  {
    // What a daemon of a release without the request account does: it takes requests in the data account.
    const user = createUser();
    const jwt = await encodeUser("earlier-daemon", user, fromPublic(auth.account.pub), { pub: { deny: [">"] }, sub: { allow: [classRows] } }, { signer: fromSeed(enc(auth.account.signingSeed!)) });
    const inbox = `_INBOX_${idFromCreds(alice.creds)}.none`, none: Msg[] = [];
    aliceRaw.nc.subscribe(inbox, { callback: (_e, m) => { none.push(m); } });
    aliceRaw.nc.publish(pin.subject, body(digest), { reply: inbox });
    const nobodyThere = await until(() => none.length === 1 && none[0]!.headers?.code === 503, 3000);
    const got: Msg[] = [];
    const earlier = await dial(dec(fmtCreds(jwt, user)));
    earlier.nc.subscribe(classRows, { callback: (_e, m) => { got.push(m); } });
    await earlier.nc.flush();
    aliceRaw.nc.publish(pin.subject, body(digest), { reply: inbox });
    const taken = await until(() => got.length === 1, 3000);
    await wait(500);
    check("a daemon of an earlier release gets the requests again, and the caller hears no \"no responders\" beside it", nobodyThere && taken && none.length === 1, { nobodyThere, taken, none: none.length });
  }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const nc of conns) await nc.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release?.();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
