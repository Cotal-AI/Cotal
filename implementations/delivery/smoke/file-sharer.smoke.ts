/**
 * The credential of a service that stores files and gives each to one agent (SPEC 13.23 "Service callers"), through the real
 * delivery daemon: a real nats-server and real minted credentials, on the default store and on the reference direct store.
 *
 *  - It stores a file, shares it with one agent and ends the share. The broker refuses it every other command of the
 *    file service, every other endpoint, every message, the roster and every store.
 *  - Closing it stops the next command, also over a connection that was open before. What it shared stays shared.
 *  - A closed lifecycle never opens again, and one that was closed before it was opened never opens.
 *  - A renewal keeps an upload that is under way.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, headers, PermissionViolationError, type NatsConnection } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  aclBucket, aclKey, anycastSubject, beginPut, commitPut, ARTIFACTS_CAPABILITY, ARTIFACTS_COMMANDS, ARTIFACTS_ENDPOINT, chatStream, chatSubject, chatSubjectPrefix, closeFileSharer, composeSpaceAuth, CotalEndpoint, createBrokerAuth,
  createSpaceAccountAuth, decodeNatsJwt, DEV_OWNER, epRequestSubject, fetchArtifact, FileSharerRefused, fileSharerState, giveArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, openFileSharer, presenceBucket, presenceKeySubject, principalKey, provisionAgentDurables, putArtifact, serverConfig, setupSpaceStreams,
  shareArtifact, unicastRecvFilter, unicastSubject, unshareArtifact, type FileSharer, type Identity, type SecretStore,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
} from "@cotal-ai/workspace";
import { referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 52;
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
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error & { code?: string; outcome?: string }) => `${e.code ?? ""} ${e.outcome ?? ""} ${e.message}`);
const ANN = `u_${"ann".padEnd(26, "a")}`;
const GIVES = ["describe", "put-begin", "put-chunk", "put-commit", "share", "unshare"];

const refRoot = mkdtempSync(join(tmpdir(), "sharer-ref-"));
const settings = { root: refRoot, port: await pickFreePort() };
await referenceServer(settings);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("file-sharer");
const spaces = { "the default store": `sharer-a-${Date.now()}`, "a direct store": `sharer-b-${Date.now()}` } as const;
type Kind = keyof typeof spaces;
const accounts = { "the default store": await createSpaceAccountAuth(broker, spaces["the default store"]), "a direct store": await createSpaceAccountAuth(broker, spaces["a direct store"]) };
const requestAccounts = { "the default store": await withRequestAccount(broker, accounts["the default store"]), "a direct store": await withRequestAccount(broker, accounts["a direct store"]) };
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, Object.values(accounts), { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"),
  extraAccounts: Object.values(requestAccounts).flatMap((r) => r.extraAccounts) }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];
const handles: DeliveryServiceHandle[] = [];

const dial = async (creds: string, reconnect = true): Promise<NatsConnection> => {
  const nc = await connect({ servers, reconnect, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
  conns.push(nc);
  return nc;
};

async function run(kind: Kind): Promise<void> {
  const cell = (name: string, ok: boolean, detail?: unknown) => check(`${kind}: ${name}`, ok, detail);
  const space = spaces[kind], account = accounts[kind], auth = composeSpaceAuth(broker, account);
  const sharerOf = (actor: string): FileSharer => ({ auth, servers, tls: false, actor, lifecycleUid: mintLifecycleUid() });
  const nowhere = sharerOf("nowhere"), unset = [await refusal(fileSharerState(nowhere)), await refusal(openFileSharer(nowhere, newIdentity())), await refusal(closeFileSharer(nowhere))];
  cell("a space without a rights store answers none of the three: reading, opening and closing all throw", unset.every((r) => r !== "ok"), unset);

  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const started = async (options: Partial<ConstructorParameters<typeof CotalEndpoint>[0]> & Pick<ConstructorParameters<typeof CotalEndpoint>[0], "card">): Promise<CotalEndpoint> => {
    const ep = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, ...options });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const provisionerEp = await started({ creds: provisioner, card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  const provisionerNc = await dial(provisioner), acls = await new Kvm(provisionerNc).open(aclBucket(space));

  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  await requestAccounts[kind].save(store);
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  if (kind === "a direct store") await bindReference(store, space, settings);
  let localGrantReads = 0;
  handles.push(await startDeliveryService({
    context: { accountPublicKey: account.account.pub, lifecycleUid: "sharer-1" },
    space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, space), endpoints: [ARTIFACTS_ENDPOINT],
    authorizeArtifacts: async ({ caller }) => {
      if (caller.owner !== DEV_OWNER) return "allowed";
      localGrantReads++;
      return "denied";
    },
  }));
  await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  const channel = "work.shared";
  const agentOf = async (actor: string, owner = ANN, reads = [channel]) => {
    const lifecycleUid = mintLifecycleUid(), principal = { owner, actor }, id = newIdentity();
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid }, { subscribe: [], allowSubscribe: reads });
    const creds = await mintCreds(auth, id, "agent", { principal, lifecycleUid, allowSubscribe: reads, allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    return { ep: await started({ creds, lifecycleUid, consume: undefined, allowSubscribe: reads, card: { id: id.id, ...principal, name: actor, kind: "agent" } }), who: { ...principal, lifecycleUid } };
  };
  const service = async (s: FileSharer, id: Identity = newIdentity(), creds: string | (() => Promise<string>) = () => openFileSharer(s, id)) =>
    started({ creds, lifecycleUid: s.lifecycleUid, card: { id: id.id, owner: DEV_OWNER, actor: s.actor, name: s.actor, kind: "endpoint" } });
  const raw = async <T,>(ep: CotalEndpoint, command: string, args: Record<string, unknown>): Promise<T> => {
    const r = await ep.invokeService(ARTIFACTS_ENDPOINT, command, args);
    if (!r.reply.ok) throw r.reply.error;
    return r.reply.data as T;
  };
  const meta = { name: "page.png", mediaType: "image/png" };
  const ann = await agentOf("one"), eve = await agentOf("two");
  const opens = async (a: typeof ann, digest: string, ref: string) => sha((await fetchArtifact(a.ep, digest, { ref })).bytes) === digest;

  // ---- what it can do ----
  const main = sharerOf("browser"), mainId = newIdentity();
  const before = await fileSharerState(main);
  const creds = await openFileSharer(main, mainId);
  cell("a lifecycle that was never opened says so, and an open one says open", before === "never-opened" && await fileSharerState(main) === "open", before);
  const sharer = await service(main, mainId, creds);
  const bytes = randomBytes(150_000), given = await giveArtifact(sharer, bytes, meta, ann.who);
  cell("it stores a file and gives it to one agent, which opens it", given.part.digest === sha(bytes) && await opens(ann, given.part.digest, given.part.ref));
  const stranger = await refusal(fetchArtifact(eve.ep, given.part.digest, { ref: given.part.ref }));
  cell("another agent of the same owner does not open it", stranger === "not-found not-executed fetch-begin: nothing is shared with you under that ref", stranger);
  const second = await shareArtifact(sharer, { digest: given.part.digest, to: eve.who });
  await unshareArtifact(sharer, { digest: given.part.digest, ref: second.ref });
  const ended = await refusal(fetchArtifact(eve.ep, given.part.digest, { ref: second.ref }));
  cell("it ends a share it made, and the other share of the file stands", ended.startsWith("not-found not-executed") && await opens(ann, given.part.digest, given.part.ref), ended);
  const unmarked = await agentOf("unmarked", DEV_OWNER, []);
  const unmarkedPut = await refusal(putArtifact(unmarked.ep, randomBytes(200), meta));
  cell("only a marked local lifecycle can store a file, without consulting the actor grant", unmarkedPut.startsWith("permission-denied not-executed") && localGrantReads === 0, unmarkedPut);

  // ---- what it cannot do ----
  const claims = decodeNatsJwt<{ exp: number; iat: number; nats: { pub: { allow: string[] }; sub: { allow: string[] } } }>(/[\w-]+\.[\w-]+\.[\w-]+/.exec(creds)![0]);
  const { pub, sub } = claims.nats, contracts = `$JS.API.DIRECT.GET.EPC_${space}.cotal.${space}.epc.>`, requests = pub.allow.filter((row) => row !== contracts);
  const named = requests.map((row) => /\.artifacts\.([a-z-]+)\./.exec(row)?.[1]);
  cell("its credential names five commands of the file service and its description, under its own lifecycle, the read of a contract by its digest and two reads of its own, and ends within the hour",
    [...new Set(named)].sort().join() === [...GIVES].sort().join() && requests.length === pub.allow.length - 1 && requests.every((row) => row.includes(`.${DEV_OWNER}.${main.actor}.${main.lifecycleUid}.`)) && sub.allow.length === 2 &&
    sub.allow[0] === `_INBOX_${mainId.id}.>` && sub.allow[1]!.includes(`.${main.lifecycleUid}.`) && claims.exp - Date.now() / 1000 <= 3600 && claims.exp - Date.now() / 1000 > 3500, { pub, sub, exp: claims.exp });

  const violations = async (credentials: string, act: (nc: NatsConnection) => void): Promise<string[]> => {
    const nc = await dial(credentials), seen: string[] = [];
    void (async () => { for await (const s of nc.status()) if (s.type === "error" && s.error instanceof PermissionViolationError) seen.push(`${s.error.operation} ${s.error.subject}`); })().catch(() => {});
    act(nc);
    await nc.flush();
    await wait(300);
    return seen;
  };
  const me = { owner: DEV_OWNER, actor: main.actor, uid: main.lifecycleUid };
  const request = (endpoint: string, command: string, caller = me) => epRequestSubject(space, { route: { mode: "one" }, endpoint, command, caller, nonce: randomBytes(16).toString("hex") });
  const others = ARTIFACTS_COMMANDS.filter((c) => !GIVES.includes(c));
  const publishes = [
    chatSubject(space, me.owner, me.actor, channel), unicastSubject(space, ANN, "one", me.owner, me.actor), anycastSubject(space, "helper", me.owner, me.actor),
    presenceKeySubject(space, me.owner, me.actor), `$KV.${aclBucket(space)}.${aclKey(principalKey(me.owner, me.actor).key, me.uid)}`,
    ...others.map((command) => request(ARTIFACTS_ENDPOINT, command)), request("delivery", "describe"), request("manager", "describe"), request("delivery", "join"), request("delivery", "list"), request("manager", "spawn"), request("manager", "ps"),
    request(ARTIFACTS_ENDPOINT, "put-begin", { owner: ANN, actor: "one", uid: ann.who.lifecycleUid }),
    "$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${presenceBucket(space)}`, `$JS.API.STREAM.MSG.GET.KV_${presenceBucket(space)}`, `$JS.API.STREAM.INFO.EPC_${space}`, `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.MSG.GET.${chatStream(space)}`,
  ];
  const reads = [`${chatSubjectPrefix(space)}>`, unicastRecvFilter(space, me.owner, me.actor), `$KV.${presenceBucket(space)}.>`, `_INBOX_${newIdentity().id}.>`, "_INBOX.>"];
  const refused = await violations(creds, (nc) => { for (const s of publishes) nc.publish(s, "{}"); });
  cell(`the broker refuses it ${publishes.length} publishes: a channel, a DM, a role, presence, its own rights row, the ${others.length} other commands of the file service, other endpoints, another caller's name and every store`,
    others.length === 5 && publishes.every((s) => refused.includes(`publish ${s}`)) && refused.length === publishes.length, { missing: publishes.filter((s) => !refused.includes(`publish ${s}`)), refused: refused.length });
  const unread = await violations(creds, (nc) => { for (const s of reads) nc.subscribe(s, { callback: () => {} }); });
  cell("the broker refuses it every read of messages, the roster and another inbox", reads.every((s) => unread.includes(`subscription ${s}`)), unread);
  const own = GIVES.map((command) => request(ARTIFACTS_ENDPOINT, command)), allowed = await violations(creds, (nc) => { for (const s of own) nc.publish(s, "{}"); nc.subscribe(sub.allow[1]!, { callback: () => {} }); });
  cell("control: the same connection may send its commands and read their answers", allowed.length === 0, allowed);

  // ---- renewal ----
  {
    const s = sharerOf("renewed"), id = newIdentity(), file = randomBytes(100_000), first = await service(s, id, await openFileSharer(s, id));
    const { uploadId, upload } = await beginPut(first, { ...meta, size: file.length, digest: sha(file) });
    if (!upload) await raw(first, "put-chunk", { uploadId, seq: 0, data: file.subarray(0, 50_000).toString("base64") });
    await first.stop();
    const again = await service(s, id, await openFileSharer(s, id));
    if (upload) await fetch(upload.url, { method: "PUT", headers: Object.fromEntries(Object.entries(upload.headers).filter(([k]) => k !== "content-length")), body: file });
    else await raw(again, "put-chunk", { uploadId, seq: 1, data: file.subarray(50_000).toString("base64") });
    const { digest } = await commitPut(again, uploadId), share = await shareArtifact(again, { digest, to: ann.who });
    cell("a renewed credential for the same lifecycle finishes an upload that began before it", digest === sha(file) && await opens(ann, digest, share.ref));
    const live = await service(s);
    cell("an endpoint that takes its credential from openFileSharer stores and gives a file", await opens(ann, ...(({ part }) => [part.digest, part.ref] as const)(await giveArtifact(live, randomBytes(300), meta, ann.who))));
  }

  // ---- the end of a credential ----
  {
    const s = sharerOf("ending"), id = newIdentity();
    await openFileSharer(s, id);
    const nc = await dial(await mintCreds(auth, id, "file-sharer", { principal: { owner: DEV_OWNER, actor: s.actor }, lifecycleUid: s.lifecycleUid, expiresInSeconds: 3 }), false);
    const connected = !nc.isClosed(), cut = await Promise.race([nc.closed().then(() => true), wait(8000).then(() => false)]);
    cell("the broker cuts a connection when its credential ends, while the lifecycle is still open", connected && cut && await fileSharerState(s) === "open", { connected, cut });
  }

  // ---- closing ----
  const kept = await putArtifact(sharer, randomBytes(200), meta);
  await closeFileSharer(main);
  const after = { put: await refusal(putArtifact(sharer, randomBytes(200), meta)), share: await refusal(shareArtifact(sharer, { digest: kept.digest, to: ann.who })), unshare: await refusal(unshareArtifact(sharer, { digest: given.part.digest, ref: given.part.ref })) };
  cell("once it is closed, a credential that has not expired stores, shares and ends nothing, over the connection that was open before",
    Object.values(after).every(result => result.startsWith("permission-denied not-executed")) && localGrantReads === 0, after);
  cell("the file it gave before stays with its recipient, which can still end that share", await opens(ann, given.part.digest, given.part.ref) &&
    await refusal(unshareArtifact(ann.ep, { digest: given.part.digest, ref: given.part.ref })) === "ok" && (await refusal(fetchArtifact(ann.ep, given.part.digest, { ref: given.part.ref }))).startsWith("not-found"));
  const isClosed = (s: FileSharer) => openFileSharer(s, newIdentity()).then(() => false, (e: unknown) => e instanceof FileSharerRefused && e.code === "closed");
  const reopened = await isClosed(main);
  await closeFileSharer(main);
  cell("a closed lifecycle opens never again, and closing it a second time succeeds", reopened && await isClosed(main) && await fileSharerState(main) === "closed");
  const early = sharerOf("early"), written = (await acls.status()).streamInfo.state.last_seq;
  await closeFileSharer(early);
  const mark = await acls.get(aclKey(principalKey(DEV_OWNER, early.actor).key, early.lifecycleUid));
  cell("a lifecycle that is closed before it was opened does not open, and the close writes its mark alone, never a row that is live",
    await fileSharerState(early) === "closed" && await isClosed(early) && mark?.operation === "PURGE" && mark.revision === written + 1, { mark: mark?.operation, at: mark?.revision, written });
  const next = { ...main, lifecycleUid: mintLifecycleUid() }, successor = await service(next);
  const lasting = sharerOf("lasting"), gave = await giveArtifact(await service(lasting), randomBytes(400), meta, ann.who);
  await closeFileSharer(lasting);
  const heir = await service({ ...lasting, lifecycleUid: mintLifecycleUid() }), touched = await refusal(unshareArtifact(heir, { digest: gave.part.digest, ref: gave.part.ref }));
  cell("the same service opens again under a new lifecycle, which cannot end a share of the one before", (await putArtifact(successor, randomBytes(200), meta)).size === 200 &&
    touched === "not-found not-executed unshare: nothing is shared with you under that ref" && await opens(ann, gave.part.digest, gave.part.ref), touched);

  // ---- races and mistakes ----
  const raced = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const s = sharerOf(`raced${i}`);
    await Promise.all([openFileSharer(s, newIdentity()).catch(() => {}), closeFileSharer(s), openFileSharer(s, newIdentity()).catch(() => {})]);
    return fileSharerState(s);
  }));
  cell("an open that races a close never leaves the lifecycle open", raced.every((s) => s === "closed"), raced);
  const twin = { ...next, lifecycleUid: mintLifecycleUid() }, beside = await service(twin);
  const both = await Promise.all([successor, beside].map((ep) => refusal(putArtifact(ep, randomBytes(200), meta))));
  await closeFileSharer(twin);
  cell("two open lifecycles of one service are both refused until one is closed", both.every((r) => r.startsWith("failed-precondition not-executed put-begin: two live lifecycles")) && await refusal(putArtifact(successor, randomBytes(200), meta)) === "ok", both);

  // ---- an agent's lifecycle is not a file sharer's ----
  const keyOf = (s: FileSharer) => aclKey(principalKey(DEV_OWNER, s.actor).key, s.lifecycleUid), code = (e: unknown) => e instanceof FileSharerRefused ? e.code : String(e);
  for (const [who, actor, reads] of [["an agent", "reader", [channel]], ["an agent that reads no channel", "silent", []]] as const) {
    const agent = await agentOf(actor, DEV_OWNER, [...reads]), s: FileSharer = { ...main, actor, lifecycleUid: agent.who.lifecycleUid }, was = await acls.get(keyOf(s));
    const tried = await Promise.all([openFileSharer(s, newIdentity()), closeFileSharer(s), fileSharerState(s)].map((p) => (p as Promise<unknown>).then(() => "done", code))), is = await acls.get(keyOf(s));
    cell(`${who} is not opened, closed or read as a file sharer, and its rights stay as they were`, tried.every((r) => r === "not-a-file-sharer") && is?.operation === "PUT" && is.revision === was?.revision, { tried, is: is?.operation });
  }
  {
    // Every reader of these rows takes one under an operation it does not know as live.
    const odd = (s: FileSharer, record: object) => {
      const h = headers();
      h.set("KV-Operation", "OTHER");
      return jetstream(provisionerNc).publish(`$KV.${aclBucket(space)}.${keyOf(s)}`, JSON.stringify({ allowSubscribe: [], issuedAllowSubscribe: [], revision: 1, updatedAt: 1, ...record }), { headers: h });
    };
    const mine = sharerOf("odd"), agents = sharerOf("oddAgent"), at = (await odd(agents, {})).seq;
    await odd(mine, { fileSharer: true });
    const state = await fileSharerState(mine);
    await closeFileSharer(mine);
    const tried = await Promise.all([openFileSharer(agents, newIdentity()), closeFileSharer(agents), fileSharerState(agents)].map((p) => (p as Promise<unknown>).then(() => "done", code)));
    cell("a row under an operation nobody knows is live: a file sharer's is closed for good, and another's is refused and stays",
      state === "open" && (await acls.get(keyOf(mine)))?.operation === "PURGE" && await isClosed(mine) && tried.every((r) => r === "not-a-file-sharer") && (await acls.get(keyOf(agents)))?.revision === at, { state, tried });
  }
  const lost = (await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const s = sharerOf(`contested${i}`);
    await Promise.all([wait(i * 4).then(() => closeFileSharer(s)).catch(() => {}), provisionAgentDurables(provisionerEp, { owner: DEV_OWNER, actor: s.actor, lifecycleUid: s.lifecycleUid }, { subscribe: [], allowSubscribe: [channel] })]);
    return (await acls.get(keyOf(s)))?.operation;
  }))).filter((o) => o !== "PUT");
  cell("a close that races the first rights of an agent never removes them", lost.length === 0, lost);

  // ---- what is not made ----
  const foreign = await mintCreds(auth, newIdentity(), "file-sharer", { principal: { owner: ANN, actor: "browser" }, lifecycleUid: mintLifecycleUid() }).then(() => "made", (e: Error) => e.message);
  cell("the credential is made for no owner but the one that no sign-in gives", foreign.includes(`only under the owner "${DEV_OWNER}"`), foreign);
  const broken = sharerOf("broken"), unmade = await refusal(openFileSharer(broken, { ...newIdentity(), id: "not-a-key" }));
  cell("an identity that gets no credential leaves its lifecycle unopened", unmade !== "ok" && await fileSharerState(broken) === "never-opened", unmade);
}

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  for (const kind of Object.keys(spaces) as Kind[]) await run(kind);
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? JSON.stringify(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const c of conns) await c.close().catch(() => {});
  for (const h of handles) await h.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(refRoot, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
