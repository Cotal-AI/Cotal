/**
 * Principal mentions (`mentionIds`), authenticated `Cotal-Delivery-Reason` header
 * (`MessageMeta.deliveryReason`), `dmOnly.mentions`, and `narrowAcl` against a real auth broker
 * and delivery daemon (SPEC §4, §5, §6.1, §8, §10, Appendix B).
 *
 * Cells:
 *   R1   durable member named in `mentionIds` → 1 DLV copy, deliveryReason: "mention"
 *   R2   durable member not named (post names another principal) → deliveryReason: "durable-channel"
 *   R3   durable readable non-member named → 1 copy, "mention", no membership row created
 *   R4   live readable non-member named → 1 copy, "mention"
 *   R5   named principal whose ACL excludes the channel → 0 DLV copies + sender mention notice
 *   R6   forged CHAT header `Cotal-Delivery-Reason: mention` with no `mentionIds` → "durable-channel"
 *   R7   payload `mentionIds` naming self → 0 copies to self, unmentioned member gets "durable-channel"
 *   R8   33 `mentionIds` → writer throws USAGE_INVALID (seq unchanged); raw publish drops mention routing
 *   R9   revoke before transfer (gated `aclFor`) + both positive controls (P1 other channel, P2 other peer)
 *   R10  catch-up race (join activation window) → named member's copy reads "mention"
 *   R11  v1 copy without header → deliveryReason undefined; unknown value → undefined + 1 warning
 *   R12  writer against daemon without `principalMentionsVersion` → TARGET_UNAVAILABLE, nothing stored
 *   R13  `dmOnly.mentions` → only "mention" copies reach handler; member copies acked unseen
 *   R14  `dmOnly.mentions` credential tries another lifecycle's `dlv_` → broker refusal
 *   N1   `narrowAcl` on absent or tombstoned row → "absent", ACL bucket keys/revisions unchanged
 *   N2   `narrowAcl` with wider list → keeps only old live entries, `issuedAllowSubscribe` unchanged
 *   N3   `narrowAcl` racing `commitAcl` (CAS conflict) → retries and ends with intersection ⊆ both inputs
 *
 * Run: pnpm smoke:mention-delivery-reason:auth   (needs `nats-server` on PATH; local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { headers } from "@nats-io/nats-core";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic } from "@nats-io/nkeys";
import {
  CotalEndpoint,
  DELIVERY_REASON_HEADER,
  DEV_OWNER,
  MENTION_NOTICE_KEY,
  MENTION_TARGETS_MAX,
  MentionTargetError,
  aclBucket,
  chatStream,
  chatSubject,
  commitAcl,
  commitMember,
  createSpaceAccountAuth,
  createSpaceAuth,
  deleteAcl,
  dlvDurable,
  dlvStream,
  dlvSubject,
  isReachable,
  livenessServeFilter,
  mintCreds,
  mintLifecycleUid,
  narrowAcl,
  nativeNkeySigner,
  newIdentity,
  openAclRegistry,
  openMembersRegistry,
  provisionAgent,
  readAcl,
  readMember,
  seedChannelRegistry,
  serverConfig,
  setupSpaceStreams,
  type CotalMessage,
  type Delivery,
  type MessageMeta,
} from "../src/index.js";
import { PLANE3_FRAME_HEADER, type Plane3DeliveryFrame } from "../src/endpoint-delivery-frame.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `mdr-${randomUUID().slice(0, 8)}`;
const legacySpace = `mdr-old-${randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { check, finish, passed, failed } = createSuite();

const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });

async function until<T>(read: () => T | undefined | false, ms = 10_000): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) return undefined;
    await sleep(40);
  }
}

async function untilAsync(read: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await read()) return true;
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
}

type Recv = { msg: CotalMessage; delivery: Delivery; meta: MessageMeta };
const textOf = (m: CotalMessage): string =>
  m.parts.find((p): p is { kind: "text"; text: string } => p.kind === "text")?.text ?? "";
const noticeData = (m: CotalMessage): { channel?: string; message?: string; names?: string[] } | undefined => {
  for (const p of m.parts) {
    if (p.kind === "data" && typeof p.data === "object" && p.data !== null && MENTION_NOTICE_KEY in p.data) {
      return (p.data as Record<string, { channel?: string; message?: string; names?: string[] }>)[MENTION_NOTICE_KEY];
    }
  }
  return undefined;
};

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const auth = await createSpaceAuth(space);
const legacyAuth = { ...auth, ...(await createSpaceAccountAuth(auth, legacySpace)) };
writeFileSync(
  join(dir, "server.conf"),
  serverConfig(auth, [auth, legacyAuth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }),
);
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
const stops: Array<() => Promise<unknown>> = [];

try {
  await awaitBrokerReady(() => isReachable(SERVERS), { servers: SERVERS, attempts: 50, delayMs: 200 });

  const openNc = (creds: string, id: string) =>
    connect({ servers: SERVERS, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${id}` });

  const provIdent = newIdentity();
  const provCreds = await mintCreds(auth, provIdent, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });
  await seedChannelRegistry({
    servers: SERVERS,
    space,
    creds: provCreds,
    file: {
      defaults: { replay: false },
      channels: {
        dur: { replay: false, deliveryClass: "durable" },
        livech: { replay: false, deliveryClass: "live" },
        restr: { replay: false, deliveryClass: "durable" },
        allowch: { replay: false, deliveryClass: "durable" },
        catchupch: { replay: false, deliveryClass: "durable" },
      },
    },
  });

  const mgr = new CotalEndpoint({
    space, servers: SERVERS, creds: provCreds,
    card: { name: "mgr", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false,
  });
  mgr.on("error", () => {});
  await mgr.start();
  stops.push(() => mgr.stop());

  const mgrNc = await openNc(provCreds, provIdent.id);
  stops.push(() => mgrNc.close());
  const mgrJsm = await jetstreamManager(mgrNc);
  const aclKv = await openAclRegistry(mgrNc, space);

  // Test-only read-only DLV stream inspector signed by the test space's account key so raw-payload
  // assertions inspect the real DLV stream without widening any shipped profile.
  const inspectIdent = newIdentity();
  const inspectJwt = await encodeUser(
    "dlv-inspector",
    fromPublic(inspectIdent.id),
    fromPublic(auth.account.pub),
    {
      pub: { allow: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${dlvStream(space)}`, `$JS.API.STREAM.MSG.GET.${dlvStream(space)}`] },
      sub: { allow: [`_INBOX_${inspectIdent.id}.>`] },
    },
    { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)) },
  );
  const inspectCreds = new TextDecoder().decode(
    fmtCreds(inspectJwt, nativeNkeySigner(new TextEncoder().encode(inspectIdent.seed))),
  );
  const inspectNc = await openNc(inspectCreds, inspectIdent.id);
  stops.push(() => inspectNc.close());
  const inspectJsm = await jetstreamManager(inspectNc);

  // Controllable aclFor gate for R9 (revoke before transfer).
  let r9GateOwner: string | undefined;
  let r9EnteredResolve: (() => void) | undefined;
  let r9Release: Promise<void> | undefined;

  const dlvIdent = newIdentity();
  const dlvCreds = await mintCreds(auth, dlvIdent, "delivery");
  const daemonWarnings: string[] = [];
  const daemon = new CotalEndpoint({
    space, servers: SERVERS, creds: dlvCreds,
    channels: [], consume: false, watchPresence: true, registerPresence: false,
    card: { name: "delivery", role: "delivery", kind: "endpoint" },
  });
  daemon.on("error", () => {});
  daemon.on("warning", (w: Error) => daemonWarnings.push(w.message));
  await daemon.start();
  await daemon.startPlane3(async (owner, uid) => {
    if (r9GateOwner === owner && r9Release) {
      r9GateOwner = undefined;
      r9EnteredResolve?.();
      await r9Release;
    }
    return daemon.aclForOwner(owner, uid);
  });
  const leaseRev = await daemon.acquireDeliveryLease(0);
  await daemon.markDeliveryLeaseReady(0, leaseRev);
  daemon.serveDeliveryLiveness(0);
  stops.push(() => daemon.stop());

  const dlvNc = await openNc(dlvCreds, dlvIdent.id);
  stops.push(() => dlvNc.close());
  const dlvJs = jetstream(dlvNc);
  const membersKv = await openMembersRegistry(dlvNc, space);

  const mkActor = async (name: string, opts: { allowSubscribe: string[]; allowPublish?: string[]; joinDurable?: string[] }) => {
    const ident = newIdentity();
    const uid = mintLifecycleUid();
    const creds = await provisionAgent(mgr, auth, ident, {
      subscribe: [],
      allowSubscribe: opts.allowSubscribe,
      allowPublish: opts.allowPublish ?? [],
      lifecycleUid: uid,
    });
    const ep = new CotalEndpoint({
      space, servers: SERVERS, creds, lifecycleUid: uid,
      channels: [], allowSubscribe: opts.allowSubscribe,
      card: { name, kind: "agent" }, consume: true, registerPresence: false, watchPresence: false,
    });
    const received: Recv[] = [];
    const warnings: string[] = [];
    ep.on("error", () => {});
    ep.on("warning", (w: Error) => warnings.push(w.message));
    ep.on("message", (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
      received.push({ msg, delivery, meta });
      delivery.ack();
    });
    await ep.start();
    stops.push(() => ep.stop());
    for (const ch of opts.joinDurable ?? []) {
      const joined = await ep.durableJoinChannel(ch);
      if (!joined.durable) throw new Error(`${name} failed durableJoinChannel(${ch}): ${joined.reason ?? "unknown"}`);
    }
    return { ep, ident, actor: ident.id, id: `${DEV_OWNER}.${ident.id}`, uid, creds, received, warnings };
  };

  const dlvStreamBodies = async (subject: string): Promise<string[]> => {
    const info = await inspectJsm.streams.info(dlvStream(space));
    const bodies: string[] = [];
    const lastSeq = info.state.last_seq;
    for (let seq = Math.max(1, info.state.first_seq); seq <= lastSeq; seq++) {
      try {
        const sm = await inspectJsm.streams.getMessage(dlvStream(space), { seq });
        if (sm && sm.subject === subject) bodies.push(sm.string());
      } catch (e) {
        if (!/no message found/i.test(String(e))) throw e;
      }
    }
    return bodies;
  };

  const sender = await mkActor("sender", {
    allowSubscribe: ["dur", "livech", "restr", "allowch", "catchupch"],
    allowPublish: ["dur", "livech", "restr", "allowch", "catchupch"],
  });
  const alice = await mkActor("alice", { allowSubscribe: ["dur"], allowPublish: ["dur"], joinDurable: ["dur"] });
  const bob = await mkActor("bob", { allowSubscribe: ["dur"], joinDurable: ["dur"] });
  const carol = await mkActor("carol", { allowSubscribe: ["dur", "livech"] });
  const blind = await mkActor("blind", { allowSubscribe: ["allowch"] });

  // ── R1 & R2: durable member named vs durable member not named (post names another principal) ─
  const post1 = await sender.ep.multicast("r1-r2-post", { channel: "dur", mentionIds: [alice.id] });
  await until(() => alice.received.some((r) => r.msg.id === post1.id) && bob.received.some((r) => r.msg.id === post1.id));
  await sleep(250);
  const aliceR1 = alice.received.filter((r) => r.msg.id === post1.id);
  const bobR2 = bob.received.filter((r) => r.msg.id === post1.id);
  check(
    "R1: durable member named in mentionIds receives 1 DLV copy with deliveryReason: mention",
    aliceR1.length === 1 && aliceR1[0].delivery.durable && aliceR1[0].meta.kind === "channel" &&
      aliceR1[0].meta.deliveryReason === "mention" && textOf(aliceR1[0].msg) === "r1-r2-post",
    aliceR1.map((r) => ({ durable: r.delivery.durable, meta: r.meta, text: textOf(r.msg) })),
  );
  check(
    "R2: durable member not named receives 1 DLV copy with deliveryReason: durable-channel",
    bobR2.length === 1 && bobR2[0].delivery.durable && bobR2[0].meta.kind === "channel" &&
      bobR2[0].meta.deliveryReason === "durable-channel" && textOf(bobR2[0].msg) === "r1-r2-post",
    bobR2.map((r) => ({ durable: r.delivery.durable, meta: r.meta, text: textOf(r.msg) })),
  );

  // ── R3: durable readable non-member named (AGTEC-6092) ────────────────────────────────────
  const post3 = await sender.ep.multicast("r3-nonmember", { channel: "dur", mentionIds: [carol.id] });
  await until(() => carol.received.some((r) => r.msg.id === post3.id));
  await sleep(250);
  const carolR3 = carol.received.filter((r) => r.msg.id === post3.id);
  const carolMemberRow = await readMember(membersKv, carol.id, "dur", carol.uid);
  check(
    "R3: durable readable non-member gets 1 mention copy and no membership row is created",
    carolR3.length === 1 && carolR3[0].delivery.durable && carolR3[0].meta.deliveryReason === "mention" &&
      textOf(carolR3[0].msg) === "r3-nonmember" && carolMemberRow === undefined,
    { count: carolR3.length, reason: carolR3[0]?.meta.deliveryReason, memberRow: carolMemberRow },
  );

  // ── R4: live readable non-member named ────────────────────────────────────────────────────
  const post4 = await sender.ep.multicast("r4-live-mention", { channel: "livech", mentionIds: [carol.id] });
  await until(() => carol.received.some((r) => r.msg.id === post4.id));
  await sleep(250);
  const carolR4 = carol.received.filter((r) => r.msg.id === post4.id);
  check(
    "R4: live readable non-member gets 1 mention copy with deliveryReason: mention",
    carolR4.length === 1 && carolR4[0].delivery.durable && carolR4[0].meta.deliveryReason === "mention" &&
      textOf(carolR4[0].msg) === "r4-live-mention",
    carolR4.map((r) => ({ durable: r.delivery.durable, meta: r.meta })),
  );

  // ── R5: named principal whose ACL excludes the channel ────────────────────────────────────
  const post5 = await sender.ep.multicast("r5-unreadable-secret", { channel: "dur", mentionIds: [blind.id, carol.id] });
  await until(() => carol.received.some((r) => r.msg.id === post5.id));
  const r5Notice = await until(() => sender.received.find((r) => noticeData(r.msg)?.message === post5.id));
  await sleep(300);
  const blindDlvBodies = await dlvStreamBodies(dlvSubject(space, DEV_OWNER, blind.actor, blind.uid));
  const blindCount = blind.received.filter((r) => r.msg.id === post5.id).length;
  const blindStreamMatches = blindDlvBodies.filter((b) => b.includes("r5-unreadable-secret")).length;
  const noticeNames = r5Notice ? noticeData(r5Notice.msg)?.names : undefined;
  check(
    "R5: unreadable mentioned principal gets 0 DLV copies and sender receives mention notice naming it",
    blindCount === 0 && blindStreamMatches === 0 && r5Notice !== undefined &&
      JSON.stringify(noticeNames) === JSON.stringify([blind.id]) &&
      carol.received.filter((r) => r.msg.id === post5.id).length === 1,
    { blindCount, blindStreamMatches, noticeNames },
  );

  // ── R6: forged CHAT header Cotal-Delivery-Reason: mention with no mentionIds ──────────────
  const senderNc = await openNc(sender.creds, sender.actor);
  stops.push(() => senderNc.close());
  const senderJs = jetstream(senderNc);
  const forgedId = randomUUID();
  const forgedHeaders = headers();
  forgedHeaders.set(DELIVERY_REASON_HEADER, "mention");
  const forgedMsg: CotalMessage = {
    id: forgedId, ts: Date.now(), space,
    from: { id: sender.id, name: "sender" },
    channel: "dur", parts: [{ kind: "text", text: "r6-forged-header" }],
  };
  await senderJs.publish(chatSubject(space, DEV_OWNER, sender.actor, "dur"), JSON.stringify(forgedMsg), {
    msgID: forgedId, headers: forgedHeaders,
  });
  await until(() => bob.received.some((r) => r.msg.id === forgedId));
  const bobR6 = bob.received.filter((r) => r.msg.id === forgedId);
  check(
    "R6: forged CHAT Cotal-Delivery-Reason header is ignored; member copy reads durable-channel",
    bobR6.length === 1 && bobR6[0].meta.deliveryReason === "durable-channel",
    bobR6.map((r) => r.meta),
  );

  // ── R7: payload mentionIds naming self ────────────────────────────────────────────────────
  const post7 = await alice.ep.multicast("r7-self-mention", { channel: "dur", mentionIds: [alice.id] });
  await until(() => bob.received.some((r) => r.msg.id === post7.id));
  await sleep(250);
  const aliceR7 = alice.received.filter((r) => r.msg.id === post7.id);
  const bobR7 = bob.received.filter((r) => r.msg.id === post7.id);
  const aliceDlvR7 = (await dlvStreamBodies(dlvSubject(space, DEV_OWNER, alice.actor, alice.uid)))
    .filter((b) => b.includes("r7-self-mention")).length;
  check(
    "R7: self-mention produces 0 copies to sender and durable-channel to unmentioned member",
    aliceR7.length === 0 && aliceDlvR7 === 0 && bobR7.length === 1 && bobR7[0].meta.deliveryReason === "durable-channel",
    { aliceCount: aliceR7.length, aliceDlvR7, bobReason: bobR7[0]?.meta.deliveryReason },
  );

  // ── R8: 33 mentionIds (writer refusal + raw publish drops mention routing) ────────────────
  const overLimit = [alice.id, carol.id, ...Array.from({ length: MENTION_TARGETS_MAX - 1 }, (_, i) => `${DEV_OWNER}.extra${i}`)];
  const seqBeforeR8 = (await mgrJsm.streams.info(chatStream(space))).state.last_seq;
  let r8WriterCode: string | undefined;
  try {
    await sender.ep.multicast("r8-over-limit", { channel: "dur", mentionIds: overLimit });
  } catch (e) {
    if (e instanceof MentionTargetError) r8WriterCode = e.code;
  }
  let r8DupCode: string | undefined;
  try {
    await sender.ep.multicast("r8-dup", { channel: "dur", mentionIds: [carol.id, carol.id] });
  } catch (e) {
    if (e instanceof MentionTargetError) r8DupCode = e.code;
  }
  const seqAfterR8Refusal = (await mgrJsm.streams.info(chatStream(space))).state.last_seq;
  const rawOverId = randomUUID();
  const warningsBeforeR8 = daemonWarnings.length;
  await senderJs.publish(
    chatSubject(space, DEV_OWNER, sender.actor, "dur"),
    JSON.stringify({
      id: rawOverId, ts: Date.now(), space,
      from: { id: sender.id, name: "sender" },
      channel: "dur", mentionIds: overLimit,
      parts: [{ kind: "text", text: "r8-raw-over-limit" }],
    } satisfies CotalMessage),
    { msgID: rawOverId },
  );
  await until(() => bob.received.some((r) => r.msg.id === rawOverId) && alice.received.some((r) => r.msg.id === rawOverId));
  await sleep(250);
  const carolR8 = carol.received.filter((r) => r.msg.id === rawOverId);
  const aliceR8 = alice.received.filter((r) => r.msg.id === rawOverId);
  const bobR8 = bob.received.filter((r) => r.msg.id === rawOverId);
  const r8Warned = daemonWarnings.slice(warningsBeforeR8).some((w) => w.includes("exceeds limit"));
  check(
    "R8: 33 mentionIds refused by writer (USAGE_INVALID, seq unchanged); raw publish routes no mentions",
    overLimit.length === 33 && r8WriterCode === "USAGE_INVALID" && r8DupCode === "USAGE_INVALID" &&
      seqAfterR8Refusal === seqBeforeR8 &&
      aliceR8.length === 1 && aliceR8[0].meta.deliveryReason === "durable-channel" &&
      bobR8.length === 1 && bobR8[0].meta.deliveryReason === "durable-channel" &&
      carolR8.length === 0 && r8Warned,
    { r8WriterCode, r8DupCode, seqBeforeR8, seqAfterR8Refusal, aliceReason: aliceR8[0]?.meta.deliveryReason, carolCount: carolR8.length, r8Warned },
  );

  // ── R9: revoke before transfer (gated aclFor) + both positive controls (P1 and P2) ────────
  const actorX = await mkActor("actorx", { allowSubscribe: ["restr", "allowch"] });
  const actorY = await mkActor("actory", { allowSubscribe: ["restr"] });
  let releaseR9!: () => void;
  r9Release = new Promise<void>((r) => { releaseR9 = r; });
  const r9Entered = new Promise<void>((r) => { r9EnteredResolve = r; });
  r9GateOwner = actorX.id;

  const post9Secret = await sender.ep.multicast("r9-secret-NR", { channel: "restr", mentionIds: [actorX.id, actorY.id] });
  const entered = await until(() => undefined, 1).then(async () => {
    const res = await Promise.race([r9Entered.then(() => true), sleep(8000).then(() => false)]);
    return res;
  });
  const narrowedR9 = await mgr.narrowAcl(actorX.id, actorX.uid, ["allowch"]);
  releaseR9();
  const post9Allowed = await sender.ep.multicast("r9-allowed-NA", { channel: "allowch", mentionIds: [actorX.id] });

  await until(() =>
    actorY.received.some((r) => r.msg.id === post9Secret.id) &&
    actorX.received.some((r) => r.msg.id === post9Allowed.id),
  );
  await sleep(300);
  const xDlvBodies = await dlvStreamBodies(dlvSubject(space, DEV_OWNER, actorX.actor, actorX.uid));
  const yR9 = actorY.received.filter((r) => r.msg.id === post9Secret.id);
  const xAllowed = actorX.received.filter((r) => r.msg.id === post9Allowed.id);
  const xSecretRecv = actorX.received.filter((r) => r.msg.id === post9Secret.id).length;
  const xSecretInDlv = xDlvBodies.filter((b) => b.includes("r9-secret-NR")).length;
  const xAllowedInDlv = xDlvBodies.filter((b) => b.includes("r9-allowed-NA")).length;
  check(
    "R9: revoke before transfer drops restricted copy for X while P1 (X on allowch) and P2 (Y on restr) deliver",
    entered && narrowedR9 === "narrowed" &&
      xSecretRecv === 0 && xSecretInDlv === 0 &&
      xAllowed.length === 1 && xAllowed[0].meta.deliveryReason === "mention" && xAllowedInDlv === 1 &&
      yR9.length === 1 && yR9[0].meta.deliveryReason === "mention" && textOf(yR9[0].msg) === "r9-secret-NR",
    { entered, narrowedR9, xSecretRecv, xSecretInDlv, xAllowedCount: xAllowed.length, xAllowedInDlv, yCount: yR9.length, yReason: yR9[0]?.meta.deliveryReason },
  );

  // ── R10: catch-up race (join activation window) ───────────────────────────────────────────
  const cuIdent = newIdentity();
  const cuUid = mintLifecycleUid();
  const cuId = `${DEV_OWNER}.${cuIdent.id}`;
  const cuObserver = await mkActor("cuobs", { allowSubscribe: ["catchupch"], joinDurable: ["catchupch"] });
  const beforeCuSeq = (await mgrJsm.streams.info(chatStream(space))).state.last_seq;
  // Post before cuActor's ACL row exists: fan-out skips cuActor, proving catch-up is the sole writer.
  const post10 = await sender.ep.multicast("r10-catchup-mention", { channel: "catchupch", mentionIds: [cuId] });
  await until(() => cuObserver.received.some((r) => r.msg.id === post10.id));
  const cuCreds = await provisionAgent(mgr, auth, cuIdent, {
    subscribe: [], allowSubscribe: ["catchupch"], allowPublish: [], lifecycleUid: cuUid,
  });
  await commitMember(membersKv, {
    channel: "catchupch", owner: cuId, lifecycleUid: cuUid,
    state: "durable-active", joinCursor: beforeCuSeq, generation: 1,
    activated: false, writerIdentity: "smoke-r10", updatedAt: Date.now(),
  });
  const cuEp = new CotalEndpoint({
    space, servers: SERVERS, creds: cuCreds, lifecycleUid: cuUid,
    channels: [], allowSubscribe: ["catchupch"],
    card: { name: "cuactor", kind: "agent" }, consume: true, registerPresence: false, watchPresence: false,
  });
  const cuReceived: Recv[] = [];
  cuEp.on("error", () => {});
  cuEp.on("message", (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
    cuReceived.push({ msg, delivery, meta });
    delivery.ack();
  });
  await cuEp.start();
  stops.push(() => cuEp.stop());
  const cuJoin = await cuEp.durableJoinChannel("catchupch");
  await until(() => cuReceived.some((r) => r.msg.id === post10.id));
  const cuR10 = cuReceived.filter((r) => r.msg.id === post10.id);
  check(
    "R10: catch-up backfill copy stamps mentioned so join activation window delivers deliveryReason: mention",
    cuJoin.durable && cuR10.length === 1 && cuR10[0].meta.deliveryReason === "mention" &&
      textOf(cuR10[0].msg) === "r10-catchup-mention",
    { cuJoin, count: cuR10.length, reason: cuR10[0]?.meta.deliveryReason },
  );

  // ── R11: v1 copy without header → undefined; unknown value → undefined + 1 warning ────────
  const r11Actor = await mkActor("r11actor", { allowSubscribe: ["dur"] });
  const r11MissingId = randomUUID();
  const r11UnknownId = randomUUID();
  const makeV1Frame = (id: string, text: string): Plane3DeliveryFrame => ({
    version: 1,
    channel: "dur",
    msg: { id, ts: Date.now(), space, from: { id: sender.id, name: "sender" }, channel: "dur", parts: [{ kind: "text", text }] },
  });
  const hMissing = headers();
  hMissing.set(PLANE3_FRAME_HEADER, "1");
  await dlvJs.publish(dlvSubject(space, DEV_OWNER, r11Actor.actor, r11Actor.uid), JSON.stringify(makeV1Frame(r11MissingId, "r11-missing")), {
    msgID: r11MissingId, headers: hMissing,
  });
  await until(() => r11Actor.received.some((r) => r.msg.id === r11MissingId));
  const warnsAfterMissing = r11Actor.warnings.length;

  const hUnknown = headers();
  hUnknown.set(PLANE3_FRAME_HEADER, "1");
  hUnknown.set(DELIVERY_REASON_HEADER, "not-a-real-reason");
  await dlvJs.publish(dlvSubject(space, DEV_OWNER, r11Actor.actor, r11Actor.uid), JSON.stringify(makeV1Frame(r11UnknownId, "r11-unknown")), {
    msgID: r11UnknownId, headers: hUnknown,
  });
  await until(() => r11Actor.received.some((r) => r.msg.id === r11UnknownId));
  const r11Missing = r11Actor.received.find((r) => r.msg.id === r11MissingId);
  const r11Unknown = r11Actor.received.find((r) => r.msg.id === r11UnknownId);
  const unknownWarnings = r11Actor.warnings.slice(warnsAfterMissing).filter((w) => w.includes("unknown delivery reason"));
  check(
    "R11: missing header yields deliveryReason undefined with 0 warnings; unknown value yields undefined + 1 warning",
    r11Missing !== undefined && r11Missing.meta.deliveryReason === undefined && warnsAfterMissing === 0 &&
      r11Unknown !== undefined && r11Unknown.meta.deliveryReason === undefined && unknownWarnings.length === 1,
    { missingReason: r11Missing?.meta.deliveryReason, warnsAfterMissing, unknownReason: r11Unknown?.meta.deliveryReason, unknownWarnings },
  );

  // ── R12: writer against daemon without principalMentionsVersion → TARGET_UNAVAILABLE ──────
  const legacyProvIdent = newIdentity();
  const legacyProvCreds = await mintCreds(legacyAuth, legacyProvIdent, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space: legacySpace, creds: legacyProvCreds });
  await seedChannelRegistry({
    servers: SERVERS, space: legacySpace, creds: legacyProvCreds,
    file: { defaults: { replay: false }, channels: { dur: { replay: false, deliveryClass: "durable" } } },
  });
  const legacyMgr = new CotalEndpoint({
    space: legacySpace, servers: SERVERS, creds: legacyProvCreds,
    card: { name: "lmgr", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false,
  });
  legacyMgr.on("error", () => {});
  await legacyMgr.start();
  stops.push(() => legacyMgr.stop());

  // Old delivery responder: bound, no principalMentionsVersion field.
  const legacyDlvIdent = newIdentity();
  const legacyDlvCreds = await mintCreds(legacyAuth, legacyDlvIdent, "delivery");
  const legacyDlvNc = await openNc(legacyDlvCreds, legacyDlvIdent.id);
  stops.push(() => legacyDlvNc.close());
  const legacySub = legacyDlvNc.subscribe(livenessServeFilter(legacySpace, "delivery"), { queue: "live.delivery" });
  void (async () => {
    for await (const m of legacySub) {
      m.respond(JSON.stringify({ plane: "delivery", responder: "bound", instance: "legacy-inst" }));
    }
  })();
  await legacyDlvNc.flush();

  const legacySenderIdent = newIdentity();
  const legacySenderUid = mintLifecycleUid();
  const legacySenderCreds = await provisionAgent(legacyMgr, legacyAuth, legacySenderIdent, {
    subscribe: [], allowSubscribe: ["dur"], allowPublish: ["dur"], lifecycleUid: legacySenderUid,
  });
  const legacySender = new CotalEndpoint({
    space: legacySpace, servers: SERVERS, creds: legacySenderCreds, lifecycleUid: legacySenderUid,
    channels: [], allowSubscribe: ["dur"],
    card: { name: "lsender", kind: "agent" }, consume: false, registerPresence: false, watchPresence: false,
  });
  legacySender.on("error", () => {});
  await legacySender.start();
  stops.push(() => legacySender.stop());

  const legacyMgrNc = await openNc(legacyProvCreds, legacyProvIdent.id);
  stops.push(() => legacyMgrNc.close());
  const legacyJsm = await jetstreamManager(legacyMgrNc);
  const legacySeqBefore = (await legacyJsm.streams.info(chatStream(legacySpace))).state.last_seq;
  let r12Code: string | undefined;
  try {
    await legacySender.multicast("r12-blocked", { channel: "dur", mentionIds: [`${DEV_OWNER}.target`] });
  } catch (e) {
    if (e instanceof MentionTargetError) r12Code = e.code;
  }
  const legacySeqAfterBlocked = (await legacyJsm.streams.info(chatStream(legacySpace))).state.last_seq;
  await legacySender.multicast("r12-plain-ok", { channel: "dur" });
  const legacySeqAfterPlain = (await legacyJsm.streams.info(chatStream(legacySpace))).state.last_seq;
  check(
    "R12: writer refuses mentionIds with TARGET_UNAVAILABLE against legacy daemon and stores nothing",
    r12Code === "TARGET_UNAVAILABLE" && legacySeqAfterBlocked === legacySeqBefore && legacySeqAfterPlain === legacySeqBefore + 1,
    { r12Code, legacySeqBefore, legacySeqAfterBlocked, legacySeqAfterPlain },
  );

  // ── R13 & R14: dmOnly.mentions + dm-reader isolation ──────────────────────────────────────
  const dmReaderIdent = newIdentity();
  const dmReaderUid = mintLifecycleUid();
  const dmReaderId = `${DEV_OWNER}.${dmReaderIdent.id}`;
  await provisionAgent(mgr, auth, dmReaderIdent, {
    subscribe: [], allowSubscribe: ["dur"], allowPublish: [], lifecycleUid: dmReaderUid,
  });
  const curDurSeq = (await mgrJsm.streams.info(chatStream(space))).state.last_seq;
  await commitMember(membersKv, {
    channel: "dur", owner: dmReaderId, lifecycleUid: dmReaderUid,
    state: "durable-active", joinCursor: curDurSeq, generation: 1,
    activated: true, writerIdentity: "smoke-r13", updatedAt: Date.now(),
  });
  const dmReaderCreds = await mintCreds(auth, dmReaderIdent, "dm-reader", {
    lifecycleUid: dmReaderUid, allowSubscribe: ["dur"],
  });
  const dmOnlyDms: CotalMessage[] = [];
  const dmOnlyMentions: Array<{ msg: CotalMessage; meta: MessageMeta }> = [];
  const dmReaderEp = new CotalEndpoint({
    space, servers: SERVERS, creds: dmReaderCreds, lifecycleUid: dmReaderUid,
    card: { name: "dmreader", kind: "endpoint" },
    consume: true, registerPresence: false, watchPresence: false, watchChannels: false, readOnce: false,
    dmOnly: {
      handler: (msg, d) => { dmOnlyDms.push(msg); d.ack(); },
      mentions: { handler: (msg, d, meta) => { dmOnlyMentions.push({ msg, meta }); d.ack(); } },
    },
  });
  dmReaderEp.on("error", () => {});
  await dmReaderEp.start();
  stops.push(() => dmReaderEp.stop());

  const r13MemberOnly = await sender.ep.multicast("r13-member-only", { channel: "dur" });
  const r13Mentioned = await sender.ep.multicast("r13-mentioned", { channel: "dur", mentionIds: [dmReaderId] });
  await until(() => dmOnlyMentions.some((r) => r.msg.id === r13Mentioned.id));
  const ownDlvName = dlvDurable(DEV_OWNER, dmReaderIdent.id, dmReaderUid);
  const dlvDrained = await untilAsync(async () => {
    const ci = await mgrJsm.consumers.info(dlvStream(space), ownDlvName);
    return ci.num_pending === 0 && ci.num_ack_pending === 0 && ci.delivered.stream_seq >= 2;
  });
  check(
    "R13: dmOnly.mentions surfaces only mention copies and acks member copies unseen",
    dlvDrained && dmOnlyMentions.length === 1 &&
      dmOnlyMentions[0].msg.id === r13Mentioned.id &&
      dmOnlyMentions[0].meta.deliveryReason === "mention" &&
      dmOnlyMentions[0].meta.kind === "channel" &&
      !dmOnlyMentions.some((r) => r.msg.id === r13MemberOnly.id) &&
      dmOnlyDms.length === 0,
    { dlvDrained, count: dmOnlyMentions.length, ids: dmOnlyMentions.map((r) => r.msg.id), dms: dmOnlyDms.length },
  );

  // R14: dm-reader credential can bind its own dlv_ (positive control) and is refused another lifecycle's dlv_.
  const rawReaderNc = await openNc(dmReaderCreds, dmReaderIdent.id);
  stops.push(() => rawReaderNc.close());
  const rawReaderJs = jetstream(rawReaderNc);
  let ownDlvOk = false;
  try {
    await rawReaderJs.consumers.get(dlvStream(space), ownDlvName);
    ownDlvOk = true;
  } catch { ownDlvOk = false; }
  let otherDlvRefused = false;
  const aliceDlvName = dlvDurable(DEV_OWNER, alice.actor, alice.uid);
  try {
    await rawReaderJs.consumers.get(dlvStream(space), aliceDlvName);
  } catch (e) {
    otherDlvRefused = /Permissions Violation/i.test(String(e));
  }
  check(
    "R14: dm-reader credential binds own dlv_ and is refused another lifecycle's dlv_ by broker",
    ownDlvOk && otherDlvRefused,
    { ownDlvOk, otherDlvRefused },
  );

  // ── N1: narrowAcl on absent or tombstoned row ─────────────────────────────────────────────
  const aclStreamName = `KV_${aclBucket(space)}`;
  const snapshotAcl = async (): Promise<{ messages: number; lastSeq: number; rows: Array<[string, number]> }> => {
    const info = await mgrJsm.streams.info(aclStreamName);
    const rows: Array<[string, number]> = [];
    for (let seq = Math.max(1, info.state.first_seq); seq <= info.state.last_seq; seq++) {
      try {
        const sm = await mgrJsm.streams.getMessage(aclStreamName, { seq });
        if (sm) rows.push([sm.subject, sm.seq]);
      } catch (e) {
        if (!/no message found/i.test(String(e))) throw e;
      }
    }
    return { messages: info.state.messages, lastSeq: info.state.last_seq, rows };
  };
  const snapBeforeAbsent = await snapshotAcl();
  const absentRes = await mgr.narrowAcl(`${DEV_OWNER}.neverexisted`, mintLifecycleUid(), ["dur"]);
  const snapAfterAbsent = await snapshotAcl();

  const tombOwner = `${DEV_OWNER}.tombactor`;
  const tombUid = mintLifecycleUid();
  await commitAcl(aclKv, tombOwner, tombUid, ["dur"]);
  await deleteAcl(aclKv, tombOwner, tombUid);
  const snapBeforeTomb = await snapshotAcl();
  const tombRes = await narrowAcl(aclKv, tombOwner, tombUid, ["dur"]);
  const snapAfterTomb = await snapshotAcl();
  check(
    "N1: narrowAcl on absent or tombstoned row returns absent and leaves ACL bucket keys/revisions unchanged",
    absentRes === "absent" && tombRes === "absent" &&
      JSON.stringify(snapAfterAbsent) === JSON.stringify(snapBeforeAbsent) &&
      JSON.stringify(snapAfterTomb) === JSON.stringify(snapBeforeTomb),
    { absentRes, tombRes },
  );

  // ── N2: narrowAcl with a list wider than the live row ─────────────────────────────────────
  const n2Owner = `${DEV_OWNER}.n2actor`;
  const n2Uid = mintLifecycleUid();
  await commitAcl(aclKv, n2Owner, n2Uid, ["dur", "allowch"]);
  const n2First = await narrowAcl(aclKv, n2Owner, n2Uid, ["dur"]);
  const n2Wide = await narrowAcl(aclKv, n2Owner, n2Uid, ["dur", "allowch", "restr", "team.>"]);
  const n2RowAfterWide = await readAcl(aclKv, n2Owner, n2Uid);
  const n2Disjoint = await narrowAcl(aclKv, n2Owner, n2Uid, ["restr"]);
  const n2RowAfterDisjoint = await readAcl(aclKv, n2Owner, n2Uid);
  check(
    "N2: narrowAcl with a wider list keeps only entries covered by old live list and leaves issuedAllowSubscribe byte-equal",
    n2First === "narrowed" && n2Wide === "unchanged" &&
      JSON.stringify(n2RowAfterWide?.record.allowSubscribe) === JSON.stringify(["dur"]) &&
      JSON.stringify(n2RowAfterWide?.record.issuedAllowSubscribe) === JSON.stringify(["dur", "allowch"]) &&
      n2Disjoint === "narrowed" &&
      JSON.stringify(n2RowAfterDisjoint?.record.allowSubscribe) === JSON.stringify([]) &&
      JSON.stringify(n2RowAfterDisjoint?.record.issuedAllowSubscribe) === JSON.stringify(["dur", "allowch"]),
    { n2First, n2Wide, afterWide: n2RowAfterWide?.record, n2Disjoint, afterDisjoint: n2RowAfterDisjoint?.record },
  );

  // ── N3: narrowAcl racing commitAcl on the same row (CAS conflict) ─────────────────────────
  const n3Owner = `${DEV_OWNER}.n3actor`;
  const n3Uid = mintLifecycleUid();
  await commitAcl(aclKv, n3Owner, n3Uid, ["dur", "allowch", "restr"]);
  let updateAttempts = 0;
  let injectedRace = false;
  const racingKv = new Proxy(aclKv, {
    get(target, prop, receiver) {
      if (prop === "update") {
        return async (key: string, data: Uint8Array, last: number) => {
          updateAttempts++;
          if (!injectedRace) {
            injectedRace = true;
            await commitAcl(aclKv, n3Owner, n3Uid, ["dur", "restr"]);
          }
          return target.update(key, data, last);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as KV;
  const n3Res = await narrowAcl(racingKv, n3Owner, n3Uid, ["dur", "allowch"]);
  const n3Final = await readAcl(aclKv, n3Owner, n3Uid);
  check(
    "N3: narrowAcl retries on CAS conflict against concurrent commitAcl and lands on intersection <= both inputs",
    n3Res === "narrowed" && updateAttempts === 2 &&
      JSON.stringify(n3Final?.record.allowSubscribe) === JSON.stringify(["dur"]) &&
      JSON.stringify(n3Final?.record.issuedAllowSubscribe) === JSON.stringify(["dur", "allowch", "restr"]),
    { n3Res, updateAttempts, final: n3Final?.record },
  );

  const EXPECTED_CELLS = 17;
  if (passed() + failed() !== EXPECTED_CELLS) {
    check(`cell count: ran ${passed() + failed()} cells, expected ${EXPECTED_CELLS}`, false);
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const stop of stops.reverse()) { try { await stop(); } catch { /* ignore */ } }
  srv.kill("SIGKILL");
  await awaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  finish();
}
