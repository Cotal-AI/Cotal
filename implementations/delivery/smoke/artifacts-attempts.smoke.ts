/**
 * Attachment attempts end to end (`artifacts` revision 4), against a real nats-server with real minted
 * credentials and the real delivery daemon serving `artifacts`.
 *
 * An attempt addresses one artifact to one peer, carried by a direct message or a Session turn. It is
 * readable only by its two ends, and only once a key the space trusts for the scope's role signed a
 * statement for the act that carried it. The space's trust and the anchors live in the records bucket:
 * this suite writes `attest.<role>` and `signer.<keyId>` there as an operator would, on a credential
 * that may write those two key families and nothing else, and signs each statement with that key.
 *
 * Every cell carries its own control: the same request that is refused is shown answered for the end
 * that is entitled to it, or the refusal is compared byte for byte with the one for an attempt that
 * does not exist.
 *
 * The cells for a lookup that fails run the same handlers over the space's real index rows, with one
 * lookup made to fail at a time, and show the same call answered once that lookup works again.
 *
 * The sweep is driven by calling `sweepOnce` on the daemon's own sweeper credential with a clock moved
 * forward, so lifetimes of days are tested in seconds.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  ARTIFACT_ATTACHMENT_PART_KIND, ARTIFACT_ATTEMPT_ACCEPTED_TTL_MS, ARTIFACTS_ATTESTER_ABSENT_DETAIL, ARTIFACTS_REQUEST_BINDING_ABSENT_DETAIL, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT,
  ARTIFACTS_ATTACH_BEGIN_COMMAND, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, attachAccept, attachBegin, attachCancel,
  attachState, canonicalJson, composeSpaceAuth, confirmAttach, CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, deprovisionAgent, DEV_OWNER, EpEnvelopeError,
  fetchArtifact, fetchAttempt, idFromCreds, isReachable, listArtifacts, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, nativeNkeySigner, newIdentity, provisionAgentDurables, putArtifact, recordsBucket, serverConfig,
  setupSpaceStreams, signArtifact, type ArtifactAttemptEnd, type ArtifactAttemptStatement, type EpServeContext, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey,
  daemonEndpointKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
} from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { AttemptVerbs } from "../src/artifact-attempts.js";
import { ArtifactIndex } from "../src/artifact-index.js";
import { attemptKey } from "../src/artifact-keys.js";
import type { ServeScope } from "../src/endpoint-bind.js";
import { sweepOnce } from "../src/artifact-sweep.js";
import { DigestLocks } from "../src/artifact-verbs.js";
import { ArtifactObjects } from "../src/stores/jetstream-store.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 27;
const { check, finish, passed, failed } = createSuite();

const requireCore = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
const { encodeUser, fmtCreds } = requireCore("@nats-io/jwt") as {
  encodeUser(name: string, user: unknown, account: unknown, perms: object, opts: { signer: unknown }): Promise<string>;
  fmtCreds(jwt: string, kp: unknown): Uint8Array;
};
const { fromPublic, fromSeed } = requireCore("@nats-io/nkeys") as { fromPublic(k: string): unknown; fromSeed(s: Uint8Array): unknown };

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}
const enc = new TextEncoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const dial = async (servers: string, creds: string): Promise<NatsConnection> =>
  connect({ servers, authenticator: credsAuthenticator(enc.encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}`, reconnect: false });
/** The serialized error of a refused call, or "ok". */
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string; details?: unknown }) =>
  JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome, ...(e.details !== undefined ? { details: e.details } : {}) }));
const FETCH_REFUSED = JSON.stringify({ code: "permission-denied", message: "fetch: not authorized for that attempt", outcome: "not-executed" });
const freshAttemptId = () => randomBytes(16).toString("base64url");

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-attempts");
const space = `artatt-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js") }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();
  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  handle = await startDeliveryService({
    context: { accountPublicKey: account.account.pub, lifecycleUid: "artattempts-ctx" },
    space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
  });
  await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  // The operator's records writer: `attest.*` and `signer.*` in this space's records bucket only.
  const bucket = recordsBucket(space);
  const writerId = newIdentity();
  const writerJwt = await encodeUser("records-writer", fromPublic(writerId.id), fromPublic(auth.account.pub), {
    pub: { allow: ["$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${bucket}`, `$KV.${bucket}.attest.>`, `$KV.${bucket}.signer.>`] },
    sub: { allow: ["_INBOX.>"] },
  }, { signer: nativeNkeySigner(enc.encode(auth.account.signingSeed)) });
  const writerNc = await connect({ servers, authenticator: credsAuthenticator(fmtCreds(writerJwt, fromSeed(enc.encode(writerId.seed)))), reconnect: false });
  conns.push(writerNc);
  const records: KV = await new Kvm(writerNc).open(bucket);
  const putRecord = async (key: string, value: unknown) => { await records.put(key, enc.encode(JSON.stringify(value))); };
  const now0 = Date.now();
  const anchorKey = (role: "dm-send" | "turn-admit", keyId: string) => {
    const id = newIdentity();
    return { keyId, publicKey: id.id, signer: nativeNkeySigner(enc.encode(id.seed)), role };
  };
  const dmKey = anchorKey("dm-send", "dmsend1"), turnKey = anchorKey("turn-admit", "turnadmit1");
  const untrusted = anchorKey("dm-send", "dmsend9");
  const writeAnchor = async (k: ReturnType<typeof anchorKey>) => putRecord(`signer.${k.keyId}.spec`, {
    keyId: k.keyId, publicKey: k.publicKey, owner: "ai.cotal", roles: [k.role], scope: { [k.role]: [ARTIFACTS_ENDPOINT] },
    validFrom: now0 - 60_000, validTo: now0 + 30 * 24 * 60 * 60 * 1000,
  });
  for (const k of [dmKey, turnKey, untrusted]) await writeAnchor(k);
  const trust = (role: "dm-send" | "turn-admit", keyIds: string[]) => putRecord(`attest.${role}`, { v: 1, keyIds, by: "operator", at: Date.now() });

  const channel = "work.files";
  const agentOf = async (actor: string) => {
    const uid = mintLifecycleUid();
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    const end: ArtifactAttemptEnd = { owner: DEV_OWNER, actor, lifecycleUid: uid };
    return { ep, end };
  };
  const alice = await agentOf("alice"), bob = await agentOf("bob"), eve = await agentOf("eve");
  const seat = await agentOf("seat"), otherSeat = await agentOf("otherseat");

  const bytesOf = (n: number, k: number) => new Uint8Array(n).map((_, i) => (i * k) % 251);
  const b1 = bytesOf(200_000, 17), d1 = sha(b1);
  await putArtifact(alice.ep, b1, { name: "plan.pdf", mediaType: "application/pdf" });

  // ---- the space must trust an attester for the scope ----
  const absent = await refusal(attachBegin(alice.ep, { digest: d1, to: bob.end, scope: { dm: {} } }));
  await trust("dm-send", [dmKey.keyId]);
  await trust("turn-admit", [turnKey.keyId]);
  const opened = await attachBegin(alice.ep, { digest: d1, to: bob.end, scope: { dm: {} } });
  const absentParsed = JSON.parse(absent) as { code?: string; outcome?: string; details?: { kind: string; scope: string }[] };
  check("attach-begin refuses a DM attempt while the space trusts no dm-send attester, naming the scope; with the record written it opens one",
    absentParsed.code === "failed-precondition" && absentParsed.outcome === "not-executed" && absentParsed.details?.[0]?.kind === ARTIFACTS_ATTESTER_ABSENT_DETAIL
      && absentParsed.details[0].scope === "dm" && /^[A-Za-z0-9_-]{22}$/.test(opened.attemptId), { absent, opened });

  // ---- a reply attempt: refused while the space cannot attest the request it answers ----
  const replyScope = { reply: { endpoint: "reports", instanceId: "inst1", command: "render", request: { id: "req1" } } };
  const replyBegin = await alice.ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_ATTACH_BEGIN_COMMAND, { digest: d1, scope: replyScope });
  // The contract refuses a `to` beside a `reply` scope; the caller's own check refuses it before it is sent.
  const replyNamed = await refusal(alice.ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_ATTACH_BEGIN_COMMAND, { digest: d1, to: bob.end, scope: replyScope })
    .then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  const pendingAfterReply = await attachState(alice.ep, [opened.attemptId]);
  check("a reply attempt is refused failed-precondition with the request-binding-absent detail, and one naming its own recipient is refused as malformed; the same caller's DM attempt opened",
    !replyBegin.reply.ok && replyBegin.reply.error?.code === "failed-precondition" && replyBegin.reply.error.outcome === "not-executed"
      && (replyBegin.reply.error.details as { kind?: string }[] | undefined)?.[0]?.kind === ARTIFACTS_REQUEST_BINDING_ABSENT_DETAIL
      && /"code":"bad-request"/.test(replyNamed) && /"outcome":"not-executed"/.test(replyNamed) && pendingAfterReply[0] === "pending",
    { replyBegin: replyBegin.reply, replyNamed, pendingAfterReply });

  // ---- only a holder of the digest opens an attempt for it ----
  const eveBegin = await refusal(attachBegin(eve.ep, { digest: d1, to: bob.end, scope: { dm: {} } }));
  check("attach-begin by a caller that never committed the digest is the collapsed refusal; the holder's own begin opened one",
    eveBegin === JSON.stringify({ code: "permission-denied", message: "attach-begin: not authorized for that attempt", outcome: "not-executed" }) && opened.attemptId.length === 22, eveBegin);

  // ---- pending: readable by no one ----
  const pendingRead = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  const missingRead = await refusal(fetchAttempt(bob.ep, freshAttemptId()));
  const pendingState = await attachState(alice.ep, [opened.attemptId]);
  check("a pending DM attempt is unreadable to its recipient, with the refusal of an attempt that does not exist, and its sender reads pending",
    pendingRead === FETCH_REFUSED && missingRead === FETCH_REFUSED && pendingState[0] === "pending", { pendingRead, missingRead, pendingState });

  // ---- the trusted hosted sender's part: a real DM, then a statement over the bytes it published ----
  const sent = await alice.ep.unicastAttributed(`${DEV_OWNER}.bob`, "the plan", { parts: [{ kind: "text", text: "the plan" }, { kind: ARTIFACT_ATTACHMENT_PART_KIND, attemptId: opened.attemptId }] });
  check("unicastAttributed returns the SHA-256 of the bytes it published beside the acknowledgement",
    sent.payloadDigest === sha(JSON.stringify(sent.msg)) && sent.ack.seq > 0 && sent.ack.duplicate === false, { payloadDigest: sent.payloadDigest, ack: sent.ack });
  const dmStatement = (attemptId: string, to: ArtifactAttemptEnd, key: ReturnType<typeof anchorKey>) => signArtifact({
    v: 1 as const, type: "dm-accept" as const, attemptId, space, from: alice.end, to,
    addressFence: { lifecycleUid: to.lifecycleUid, sequence: 1 }, seq: sent.ack.seq, messageId: sent.msg.id, messageDigest: sent.payloadDigest,
    ts: Date.now(), signer: { keyId: key.keyId },
  }, key.signer) as ArtifactAttemptStatement;

  const forged = await refusal(attachAccept(alice.ep, { attemptId: opened.attemptId, statement: dmStatement(opened.attemptId, bob.end, untrusted) }));
  const stillPending = await attachState(alice.ep, [opened.attemptId]);
  const good = dmStatement(opened.attemptId, bob.end, dmKey);
  await attachAccept(alice.ep, { attemptId: opened.attemptId, statement: good });
  check("a statement signed by a registered key the space does not name in attest.dm-send is refused and changes nothing; the trusted key's statement is accepted",
    forged === JSON.stringify({ code: "permission-denied", message: "attach-accept: not authorized for that attempt", outcome: "not-executed" })
      && stillPending[0] === "pending" && (await attachState(alice.ep, [opened.attemptId]))[0] === "accepted", { forged, stillPending });

  await wait(5);
  const repeat = await refusal(attachAccept(alice.ep, { attemptId: opened.attemptId, statement: good }));
  const different = await refusal(attachAccept(alice.ep, { attemptId: opened.attemptId, statement: dmStatement(opened.attemptId, bob.end, dmKey) }));
  check("attach-accept repeated with the accepted statement answers and changes nothing; a different statement for it is refused",
    repeat === "ok" && /attach-accept: not authorized/.test(different), { repeat, different });

  // ---- the recipient reads; an unrelated account in the same space gets the not-found refusal ----
  const got = await fetchAttempt(bob.ep, opened.attemptId);
  check("the DM's recipient reads the accepted attempt and the client verifies the bytes against the digest the daemon names",
    got.digest === d1 && sha(got.bytes) === d1 && got.name === "plan.pdf" && got.mediaType === "application/pdf", { digest: got.digest, size: got.bytes.byteLength });
  const eveRead = await refusal(fetchAttempt(eve.ep, opened.attemptId));
  const eveMissing = await refusal(fetchAttempt(eve.ep, freshAttemptId()));
  const senderRead = await fetchAttempt(alice.ep, opened.attemptId).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  const viaChannel = await refusal(fetchArtifact(eve.ep, d1, channel));
  check("an unrelated account in the same space gets, for the accepted attempt, the refusal it gets for an attempt that does not exist, and no channel read of its digest; the sender reads it",
    eveRead === FETCH_REFUSED && eveMissing === FETCH_REFUSED && senderRead === d1 && /unknown digest/.test(viaChannel), { eveRead, eveMissing, senderRead, viaChannel });

  // ---- the sender's own view of attempt state ----
  const states = await attachState(alice.ep, [opened.attemptId, freshAttemptId()]);
  const recipientView = await attachState(bob.ep, [opened.attemptId]);
  check("attach-state answers accepted only to the attempt's sender; the recipient and an unknown id read refused",
    states[0] === "accepted" && states[1] === "refused" && recipientView[0] === "refused", { states, recipientView });

  // ---- revocation: the attester key leaves attest.dm-send, then comes back; then its anchor is revoked ----
  const before = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  await trust("dm-send", []);
  const paused = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  await trust("dm-send", [dmKey.keyId]);
  const restored = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  check("removing the accepting key from attest.dm-send refuses the recipient's next read, and naming it again restores the read",
    before === "ok" && paused === FETCH_REFUSED && restored === "ok", { before, paused, restored });

  const b2 = bytesOf(4_000, 29), d2 = sha(b2);
  await putArtifact(alice.ep, b2, { name: "notes.txt", mediaType: "text/plain" });
  const second = await attachBegin(alice.ep, { digest: d2, to: bob.end, scope: { dm: {} } });
  await attachAccept(alice.ep, { attemptId: second.attemptId, statement: dmStatement(second.attemptId, bob.end, dmKey) });
  const beforeCancel = await refusal(fetchAttempt(bob.ep, second.attemptId));
  const recipientCancel = await refusal(attachCancel(bob.ep, second.attemptId));
  await attachCancel(alice.ep, second.attemptId);
  await attachCancel(alice.ep, second.attemptId);
  const afterCancel = await refusal(fetchAttempt(bob.ep, second.attemptId));
  const cancelledState = await attachState(alice.ep, [second.attemptId]);
  check("the sender's cancel, idempotent, refuses the recipient's next read; the recipient of a DM attempt may not cancel it",
    beforeCancel === "ok" && /attach-cancel: not authorized/.test(recipientCancel) && afterCancel === FETCH_REFUSED && cancelledState[0] === "cancelled",
    { beforeCancel, recipientCancel, afterCancel, cancelledState });

  const beforeRevoke = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  await putRecord(`signer.${dmKey.keyId}.status`, { revoked: true });
  const revoked = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  check("revoking the accepting key's anchor refuses the recipient's read while attest.dm-send still names the key",
    beforeRevoke === "ok" && revoked === FETCH_REFUSED, { beforeRevoke, revoked });

  // ---- the recipient is gone: its read stops, and the sender's view of its own attempt does not change ----
  await putRecord(`signer.${dmKey.keyId}.status`, { revoked: false });
  const carol = await agentOf("carol");
  const b6 = bytesOf(6_000, 31), d6 = sha(b6);
  await putArtifact(alice.ep, b6, { name: "brief.txt", mediaType: "text/plain" });
  const toCarol = await attachBegin(alice.ep, { digest: d6, to: carol.end, scope: { dm: {} } });
  await attachAccept(alice.ep, { attemptId: toCarol.attemptId, statement: dmStatement(toCarol.attemptId, carol.end, dmKey) });
  const carolBefore = await refusal(fetchAttempt(carol.ep, toCarol.attemptId));
  const pendingToCarol = await attachBegin(alice.ep, { digest: d6, to: carol.end, scope: { dm: {} } });
  await deprovisionAgent({ servers, space, targetId: "carol", lifecycleUid: carol.end.lifecycleUid,
    creds: await mintCreds(auth, newIdentity(), "deprovisioner", { deprovisionTarget: { principal: "carol", lifecycleUid: carol.end.lifecycleUid } }) });
  const carolAfter = await refusal(fetchAttempt(carol.ep, toCarol.attemptId));
  const senderAfter = await refusal(fetchAttempt(alice.ep, toCarol.attemptId));
  const afterRetire = await attachState(alice.ep, [toCarol.attemptId, pendingToCarol.attemptId]);
  check("after the recipient's lifecycle is removed neither end reads the attempt, and the sender still reads accepted and pending, so its state never reports the recipient",
    carolBefore === "ok" && carolAfter === FETCH_REFUSED && senderAfter === FETCH_REFUSED && afterRetire[0] === "accepted" && afterRetire[1] === "pending",
    { carolBefore, carolAfter, senderAfter, afterRetire });
  const lateAccept = await refusal(attachAccept(alice.ep, { attemptId: pendingToCarol.attemptId, statement: dmStatement(pendingToCarol.attemptId, carol.end, dmKey) }));
  check("a trusted statement for a recipient that is no longer current is the collapsed refusal",
    lateAccept === JSON.stringify({ code: "permission-denied", message: "attach-accept: not authorized for that attempt", outcome: "not-executed" }), lateAccept);

  // ---- a Session turn: the owner gives its own seat a turn carrying an attempt ----
  const b3 = bytesOf(9_000, 37), d3 = sha(b3);
  await putArtifact(alice.ep, b3, { name: "diagram.png", mediaType: "image/png" });
  const runtimeId = "rt-seat-1";
  const turn = await attachBegin(alice.ep, { digest: d3, to: seat.end, scope: { turn: { runtimeId } } });
  const turnStatement = (attemptId: string, admittedBy: string) => signArtifact({
    v: 1 as const, type: "turn-admit" as const, attemptId, space, from: alice.end, to: seat.end, runtimeId: admittedBy, turnId: "TURN1",
    host: { id: "manager1", instanceId: "inst1", epoch: 1 },
    turnDigest: sha(canonicalJson({ text: "read the diagram", attempts: [attemptId] })), ts: Date.now(), signer: { keyId: turnKey.keyId },
  }, turnKey.signer) as ArtifactAttemptStatement;
  const seatEarly = await refusal(fetchAttempt(seat.ep, turn.attemptId));
  const wrongRuntime = await refusal(attachAccept(alice.ep, { attemptId: turn.attemptId, statement: turnStatement(turn.attemptId, "rt-other") }));
  await attachAccept(alice.ep, { attemptId: turn.attemptId, statement: turnStatement(turn.attemptId, runtimeId) });
  const seatRead = await fetchAttempt(seat.ep, turn.attemptId).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("a turn attempt is unreadable to its seat until its admission statement is accepted; a statement for another process is refused",
    seatEarly === FETCH_REFUSED && /attach-accept: not authorized/.test(wrongRuntime) && seatRead === d3, { seatEarly, wrongRuntime, seatRead });
  const otherRead = await refusal(fetchAttempt(otherSeat.ep, turn.attemptId));
  check("the session's agent reads the turn attempt; another agent of the same owner gets the not-found refusal",
    seatRead === d3 && otherRead === FETCH_REFUSED, { seatRead, otherRead });
  const seatCancel = await refusal(attachCancel(seat.ep, turn.attemptId));
  const seatAfter = await refusal(fetchAttempt(seat.ep, turn.attemptId));
  check("the seat, as a turn attempt's recipient, cancels it, and its next read is refused",
    seatCancel === "ok" && seatAfter === FETCH_REFUSED, { seatCancel, seatAfter });

  // ---- channel attachments are unchanged ----
  const b4 = bytesOf(3_000, 41), d4 = sha(b4);
  await putArtifact(alice.ep, b4, { name: "chan.bin", mediaType: "application/octet-stream" });
  const post = await alice.ep.multicastWithAck("in the channel", { channel, parts: [{ kind: "artifact", name: "chan.bin", mediaType: "application/octet-stream", digest: d4, size: b4.byteLength }] });
  await confirmAttach(alice.ep, { digest: d4, channel, seq: post.seq });
  const chanRead = await fetchArtifact(eve.ep, d4, channel);
  const listed = await listArtifacts(eve.ep, { channel });
  check("a channel attachment still confirms and fetches by digest and channel, and the channel lists it alone, never an attempt",
    sha(chanRead.bytes) === d4 && listed.rows.length === 1 && listed.rows[0]!.digest === d4, listed);

  // ---- the sweep: an accepted attempt holds its bytes, a pending one does not, and an accepted one lapses ----
  await putRecord(`signer.${dmKey.keyId}.status`, { revoked: false });
  const b5 = bytesOf(2_000, 43), d5 = sha(b5);
  await putArtifact(alice.ep, b5, { name: "draft.txt", mediaType: "text/plain" });
  const pendingOnly = await attachBegin(alice.ep, { digest: d5, to: bob.end, scope: { dm: {} } });
  const dataNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  const sweeperNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!);
  conns.push(dataNc, sweeperNc);
  const kvm = new Kvm(sweeperNc);
  const sweepKv = { attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)) };
  const objects = new ArtifactObjects(dataNc, space, sweeperNc);

  // ---- a lookup that fails is `unavailable`, never a refusal or a state ----
  const kvmData = new Kvm(dataNc);
  const attachKv = await kvmData.open(artifactAttachBucket(space));
  const faults = { caller: false, ends: false, trust: false, row: false, bytes: false };
  const failing = async <T>(fault: keyof typeof faults, answer: () => T | Promise<T>): Promise<T> => {
    if (faults[fault]) throw new Error("the read did not answer");
    return answer();
  };
  const faultyAttach = new Proxy(attachKv, { get: (t, p) => {
    const v = Reflect.get(t, p) as unknown;
    if (p === "get") return (key: string) => key.startsWith("=t.") ? failing("row", () => t.get(key)) : t.get(key);
    return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
  } }) as KV;
  const faultyObjects = new Proxy(objects, { get: (t, p) => {
    const v = Reflect.get(t, p) as unknown;
    if (p === "stat") return (digest: string) => failing("bytes", () => t.stat(digest));
    return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
  } }) as ArtifactObjects;
  const currentOf = new Map([alice, bob].map((a) => [a.end.actor, a.end.lifecycleUid]));
  const trustRecords = new Map<string, unknown>([
    ["attest.dm-send", { v: 1, keyIds: [dmKey.keyId] }],
    [`signer.${dmKey.keyId}.spec`, { keyId: dmKey.keyId, publicKey: dmKey.publicKey, owner: "ai.cotal", roles: ["dm-send"], scope: { "dm-send": [ARTIFACTS_ENDPOINT] },
      validFrom: now0 - 60_000, validTo: now0 + 30 * 24 * 60 * 60 * 1000 }],
  ]);
  let trustDeleted = false;
  const faultyVerbs = new AttemptVerbs({
    space, locks: new DigestLocks(), direct: () => false,
    stores: () => ({ index: new ArtifactIndex({ attach: faultyAttach, possess: attachKv, reserve: attachKv }), objects: faultyObjects }),
    fenceCaller: async (c, command) => {
      if (faults.caller) throw new EpEnvelopeError("unavailable", `${command}: the read ACL is unreadable right now; retry`, undefined, "not-executed");
      if (currentOf.get(c.actor) !== c.uid) throw new EpEnvelopeError("permission-denied", `${command}: not authorized`, undefined, "not-executed");
      return { owner: c.owner, actor: c.actor, uid: c.uid };
    },
    currentLifecycle: (_owner, actor) => failing("ends", () => currentOf.get(actor)),
    readRecord: (key) => failing("trust", () => {
      if (trustDeleted) throw new EpEnvelopeError("failed-precondition", `the record ${key} carries a DEL marker`);
      return trustRecords.has(key) ? { value: trustRecords.get(key) } : undefined;
    }),
  });
  const openScope: ServeScope = { generation: 1, fence: { check: () => {} } } as unknown as ServeScope;
  const as = (end: ArtifactAttemptEnd, args: Record<string, unknown>) =>
    ({ subject: { caller: { owner: end.owner, actor: end.actor, uid: end.lifecycleUid } }, request: { args } }) as unknown as EpServeContext;
  /** Run `call` with one lookup failing. */
  const during = async (fault: keyof typeof faults, call: () => Promise<unknown>): Promise<string> => {
    faults[fault] = true;
    try { return await refusal(call()); } finally { faults[fault] = false; }
  };
  const isUnavailable = (r: string) => { const e = r === "ok" ? {} : JSON.parse(r) as { code?: string; outcome?: string }; return e.code === "unavailable" && e.outcome === "not-executed"; };
  const held = await attachBegin(alice.ep, { digest: d6, to: bob.end, scope: { dm: {} } });
  const heldStatement = dmStatement(held.attemptId, bob.end, dmKey);
  const acceptHeld = () => faultyVerbs.accept(openScope)(as(alice.end, { attemptId: held.attemptId, statement: heldStatement }));
  const cancelAs = (end: ArtifactAttemptEnd) => () => faultyVerbs.cancel(openScope)(as(end, { attemptId: held.attemptId }));
  const stateAs = (end: ArtifactAttemptEnd) => () => faultyVerbs.state(openScope)(as(end, { attemptIds: [held.attemptId] }));
  const readHeld = () => faultyVerbs.fetchGate(as(bob.end, {}), "fetch-begin", held.attemptId);
  const heldState = async () => (await stateAs(alice.end)()).states[0];

  const acceptFaults = { caller: await during("caller", acceptHeld), row: await during("row", acceptHeld), ends: await during("ends", acceptHeld), trust: await during("trust", acceptHeld), bytes: await during("bytes", acceptHeld) };
  const pendingThrough = await heldState();
  check("attach-accept with the caller, the row, an end, the trust record or the bytes unreadable is unavailable and not-executed each time, and the attempt stays pending",
    Object.values(acceptFaults).every(isUnavailable) && pendingThrough === "pending", { acceptFaults, pendingThrough });
  trustDeleted = true;
  const deletedTrust = await refusal(acceptHeld());
  trustDeleted = false;
  const acceptedAfter = await refusal(acceptHeld());
  check("a deleted trust record is the collapsed refusal, not unavailable; the same statement is accepted once every lookup answers",
    /"code":"permission-denied","message":"attach-accept: not authorized for that attempt","outcome":"not-executed"/.test(deletedTrust) && acceptedAfter === "ok" && await heldState() === "accepted",
    { deletedTrust, acceptedAfter });

  const stateFaults = { caller: await during("caller", stateAs(alice.end)), row: await during("row", stateAs(alice.end)) };
  const stateBlind = { ends: await during("ends", async () => { if (await heldState() !== "accepted") throw new Error("not accepted"); }),
    bytes: await during("bytes", async () => { if (await heldState() !== "accepted") throw new Error("not accepted"); }) };
  const formerAlice = { ...alice.end, lifecycleUid: mintLifecycleUid() };
  const formerState = await refusal(stateAs(formerAlice)());
  check("attach-state with the caller or the row unreadable refuses the call as unavailable, reads accepted with the ends or the bytes unreadable, and refuses a caller that is not current",
    isUnavailable(stateFaults.caller) && isUnavailable(stateFaults.row) && stateBlind.ends === "ok" && stateBlind.bytes === "ok" && /"code":"permission-denied"/.test(formerState),
    { stateFaults, stateBlind, formerState });

  const readFaults = { caller: await during("caller", readHeld), row: await during("row", readHeld), ends: await during("ends", readHeld), trust: await during("trust", readHeld) };
  const readAfter = await refusal(readHeld());
  check("a read by attempt keeps its one refusal whichever lookup fails, and is served once they answer",
    Object.values(readFaults).every((r) => r === FETCH_REFUSED) && readAfter === "ok", { readFaults, readAfter });

  const cancelFaults = { caller: await during("caller", cancelAs(alice.end)), row: await during("row", cancelAs(alice.end)) };
  const stillAccepted = await heldState();
  const cancelFormer = await refusal(cancelAs(formerAlice)());
  const cancelled = await refusal(cancelAs(alice.end)());
  const good0 = await attachKv.get(attemptKey(held.attemptId));
  await attachKv.put(attemptKey(held.attemptId), enc.encode("{not json"));
  const unparsed = { cancel: await refusal(cancelAs(alice.end)()), state: await refusal(stateAs(alice.end)()) };
  await attachKv.put(attemptKey(held.attemptId), good0!.value);
  check("attach-cancel with the caller or the row unreadable is unavailable and changes nothing, a caller that is not current is refused, and a row that does not parse is unavailable, never absent",
    Object.values(cancelFaults).every(isUnavailable) && stillAccepted === "accepted" && /attach-cancel: not authorized for that attempt/.test(cancelFormer) && cancelled === "ok"
      && isUnavailable(unparsed.cancel) && isUnavailable(unparsed.state) && await heldState() === "cancelled",
    { cancelFaults, stillAccepted, cancelFormer, cancelled, unparsed });

  const sweep = (offsetMs: number) => sweepOnce({ space, objects, kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now: () => Date.now() + offsetMs });
  const twoDays = 2 * 24 * 60 * 60 * 1000;
  const r1 = await sweep(twoDays);
  const heldRead = await fetchAttempt(bob.ep, opened.attemptId).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  const pendingGone = await objects.stat(d5);
  const pendingLapsed = await attachState(alice.ep, [pendingOnly.attemptId]);
  check("two days on, the accepted attempt's bytes survive the sweep and still read, while a digest only a pending attempt named is lapsed and reclaimed",
    heldRead === d1 && pendingGone === undefined && r1.attemptsLapsed >= 1 && pendingLapsed[0] === "lapsed", { r1, heldRead, pendingLapsed });
  const r2 = await sweep(ARTIFACT_ATTEMPT_ACCEPTED_TTL_MS + twoDays);
  const lapsedRead = await refusal(fetchAttempt(bob.ep, opened.attemptId));
  const lapsedState = await attachState(alice.ep, [opened.attemptId]);
  const d1Gone = await objects.stat(d1);
  check("past its accepted lifetime the attempt lapses: the recipient's read is refused, the sender reads lapsed, and its bytes are reclaimed",
    lapsedRead === FETCH_REFUSED && lapsedState[0] === "lapsed" && d1Gone === undefined && r2.attemptsLapsed >= 1, { r2, lapsedRead, lapsedState });
  await putArtifact(alice.ep, b2, { name: "notes.txt", mediaType: "text/plain" });
  const stale = await alice.ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_ATTACH_BEGIN_COMMAND, { digest: d2, to: { ...bob.end, lifecycleUid: mintLifecycleUid() }, scope: { dm: {} } });
  const current = await refusal(attachBegin(alice.ep, { digest: d2, to: bob.end, scope: { dm: {} } }));
  check("attach-begin toward a lifecycle that is not the recipient's current one is the collapsed refusal; toward the current one it opens",
    !stale.reply.ok && stale.reply.error?.message === "attach-begin: not authorized for that attempt" && current === "ok", { stale: stale.reply, current });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const nc of conns) await nc.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
