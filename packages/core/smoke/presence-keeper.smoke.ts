/**
 * Cell 10 - the presence-keeper credential, static-auth half of sleep and wake step 4
 * (docs/design/sleep-and-wake.md section 2 and section 8 cell 10).
 *
 * Boots its own JWT-auth nats-server, provisions the space the real way (provisioner ->
 * `setupSpaceStreams`), mints a `presence-keeper` credential for one sleeping agent, and proves
 * the exact broker boundary on a live broker:
 *
 *   - BROKER CONFINEMENT: `pub.allow` carries only `$JS.API.INFO` and
 *     `$KV.cotal_presence_<space>.<owner>.<actor>`, and `sub.allow` carries only
 *     `_INBOX_<connId>.>` (on NATS 2.14 an empty `sub.allow` without `sub.deny` leaves
 *     subscriptions unrestricted, whereas scoping `sub.allow` to the keeper's own reply inbox
 *     denies every other subscription). The broker denies every other presence key (another
 *     actor, another owner), the bucket wildcard, every chat/DM/anycast plane, native
 *     subscriptions (DM, chat, presence `$KV.>`, another connection's `_INBOX_<other>.>`),
 *     consumer verbs (`CREATE`/`INFO`/`MSG.NEXT`/`ACK`), and JetStream stream-admin API verbs
 *     (`$JS.API.STREAM.DELETE`/`PURGE`/`UPDATE`/`MSG.DELETE`).
 *   - MANAGER / AUTHORITY BOUNDARY: NATS KV operations on that one `<owner>.<actor>` key
 *     (including `kv.put` and native key-level `kv.delete`/`kv.purge` markers) all publish to
 *     `$KV.cotal_presence_<space>.<owner>.<actor>`, and the broker JWT neither inspects KV
 *     headers/payloads (`status: "asleep"` vs other KV writes on that key) nor binds
 *     `lifecycleUid` (`lifecycleUid` is syntax-validated on the mint pin). Verifying the `asleep`
 *     table or current lifecycle head before minting, writing `status: "asleep"`, and closing and
 *     revoking the keeper before wake, retirement, or alias handoff are enforced by the holding
 *     Manager and authority.
 *   - TTL: one-shot profile with a 3600-second default lifetime.
 *
 * Run: pnpm smoke:presence-keeper (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  isReachable,
  createSpaceAuth,
  mintCreds,
  mintLifecycleUid,
  serverConfig,
  newIdentity,
  setupSpaceStreams,
  CREDENTIAL_LIFETIMES,
  inspectCredHealth,
  chatSubject,
  unicastSubject,
  anycastSubject,
  presenceBucket,
  presenceAsleepKeySubject,
  principalKey,
  dmDurable,
  dmStream,
  lastKvEntries,
  DEV_OWNER,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const EXPECTED_PASS = 38;
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ FAIL: ${name}`, extra ?? "");
  }
};

async function rejectsCall(fn: () => unknown): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

const space = `keeper-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

/** Publish `subject` as a request from a connection on `creds`. An Authorization/Permissions
 *  Violation => DENIED (the broker refused the publish); anything else (No Responders / timeout /
 *  a JetStream API reply) => ALLOWED (the publish itself was accepted). `inboxPrefix` matches the
 *  cred's `_INBOX_<id>.>` subscribe row so the reply side is never the gate. */
async function tryPublish(creds: string, subject: string, id: string): Promise<"allowed" | "denied"> {
  const nc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${id}`,
    maxReconnectAttempts: 0,
  });
  try {
    await nc.request(subject, new Uint8Array(0), { timeout: 500 });
    return "allowed";
  } catch (e) {
    const msg = (e as Error).message.toLowerCase();
    if (msg.includes("authorization") || msg.includes("permission")) return "denied";
    return "allowed";
  } finally {
    await nc.drain().catch(() => {});
    await nc.close().catch(() => {});
  }
}

/** Subscribe to `subject` on `creds`; "denied" when a permission violation surfaces on the
 *  connection's status channel or the sub callback, else "allowed" when the sub stays live
 *  through the grace window. Mirrors manager-split-auth.smoke.ts. */
async function trySubscribe(creds: string, id: string, subject: string, graceMs = 400): Promise<"allowed" | "denied"> {
  const nc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${id}`,
    maxReconnectAttempts: 0,
  });
  let denied = false;
  void (async () => {
    for await (const s of nc.status()) {
      const blob = `${(s as { type?: string }).type ?? ""} ${(s as { data?: unknown }).data ?? ""}`;
      if (/permission|authorization/i.test(blob)) denied = true;
    }
  })().catch(() => {});
  const sub = nc.subscribe(subject, { callback: (err) => { if (err) denied = true; } });
  await nc.flush().catch(() => { denied = true; });
  await wait(graceMs);
  try { sub.unsubscribe(); } catch { /* ignore */ }
  await nc.drain().catch(() => {});
  await nc.close().catch(() => {});
  return denied ? "denied" : "allowed";
}

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    if (await isReachable(SERVERS)) { up = true; break; }
    await wait(200);
  }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);

  const DM = dmStream(space);
  const PKV = `KV_${presenceBucket(space)}`;

  // Provision streams and buckets through the real provisioner profile.
  const provId = newIdentity();
  const provCreds = await mintCreds(auth, provId, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });

  const sleeper = newIdentity();
  const sleeperUid = mintLifecycleUid();
  const foreign = newIdentity();
  const FOREIGN_OWNER = "someoneelse";

  const keeperId = newIdentity();
  const keeperCreds = await mintCreds(auth, keeperId, "presence-keeper", {
    presenceKeeper: { owner: DEV_OWNER, actor: sleeper.id, lifecycleUid: sleeperUid },
  });

  console.log("lifetime classification and minted JWT bounds:");
  const lifetime = CREDENTIAL_LIFETIMES["presence-keeper"];
  check("one-shot class", lifetime?.class === "one-shot", lifetime);
  check("one-hour default TTL", lifetime?.defaultTtlSeconds === 3600, lifetime);
  const health = inspectCredHealth(keeperCreds);
  check("minted JWT carries a healthy 3600s exp window",
    health.state === "healthy" && typeof health.iat === "number" && typeof health.exp === "number" && health.exp - health.iat === 3600,
    health);

  const sleeperKey = principalKey(DEV_OWNER, sleeper.id).key;
  const foreignKey = principalKey(DEV_OWNER, foreign.id).key;
  const key = presenceAsleepKeySubject(space, DEV_OWNER, sleeper.id);
  check("subject builder: $KV.<presence bucket>.<owner>.<actor>",
    key === `$KV.${presenceBucket(space)}.${sleeperKey}`, key);

  const badTokens = ["*", ">", "a.b", "a-b", ""];
  const badSubjectTokensRejected = (await Promise.all([
    ...badTokens.map((bad) => rejectsCall(() => presenceAsleepKeySubject(space, bad, sleeper.id))),
    ...badTokens.map((bad) => rejectsCall(() => presenceAsleepKeySubject(space, DEV_OWNER, bad))),
  ])).every(Boolean);
  check("subject builder refuses wildcard, dot, hyphen, or empty token in owner/actor", badSubjectTokensRejected);

  check("reply inbox subscribe on own _INBOX_<connId>.> ALLOWED",
    await trySubscribe(keeperCreds, keeperId.id, `_INBOX_${keeperId.id}.probe`) === "allowed");

  console.log("target key writes and exact KV subject boundary:");
  const asleepAt = Date.now();
  const asleepRow = JSON.stringify({
    card: { id: sleeperKey, name: "sleeper", kind: "agent" },
    status: "asleep",
    sleep: { at: asleepAt },
    lifecycleUid: sleeperUid,
    ts: asleepAt,
  });
  const putOutcome = await tryPublish(keeperCreds, key, keeperId.id);
  check("publish own target key ALLOWED", putOutcome === "allowed", putOutcome);

  let foreignKvDeleteDenied = false;
  {
    const knc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(keeperCreds)),
      inboxPrefix: `_INBOX_${keeperId.id}`,
      maxReconnectAttempts: 0,
    });
    let permErr = false;
    void (async () => {
      for await (const s of knc.status()) {
        const blob = `${(s as { type?: string }).type ?? ""} ${(s as { data?: unknown }).data ?? ""}`;
        if (/permission|authorization/i.test(blob)) permErr = true;
      }
    })().catch(() => {});
    try {
      const kv = await new Kvm(knc).open(presenceBucket(space));
      await kv.put(sleeperKey, new TextEncoder().encode(asleepRow));
      check("KV put on the target key succeeds (asleep record written)", true);

      // Native KV key-level delete on the target `<owner>.<actor>` key publishes to that same
      // `$KV.<bucket>.<owner>.<actor>` subject (the broker confines by subject, not KV header or
      // lifecycleUid, so Manager/authority owns revoking the keeper before wake or handoff).
      await kv.delete(sleeperKey);
      await kv.put(sleeperKey, new TextEncoder().encode(asleepRow));
      check("native KV key-level delete and re-put on own target key share the $KV.<bucket>.<owner>.<actor> grant", true);

      // Native KV delete on another actor's key publishes to `$KV.<bucket>.<owner>.<foreign>` and
      // is broker-denied.
      try {
        await Promise.race([
          kv.delete(foreignKey),
          wait(800).then(() => { throw new Error("kv.delete foreign timeout"); }),
        ]);
      } catch (e) {
        const msg = (e as Error).message.toLowerCase();
        if (permErr || msg.includes("permission") || msg.includes("authorization")) {
          foreignKvDeleteDenied = true;
        }
      }
    } finally {
      await knc.drain().catch(() => {});
      await knc.close().catch(() => {});
    }
  }
  {
    // Peer read: an `operator`-cred connection reads the sleeper's record back via Direct Get.
    const opId = newIdentity();
    const opCreds = await mintCreds(auth, opId, "operator");
    const pnc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(opCreds)),
      inboxPrefix: `_INBOX_${opId.id}`,
      maxReconnectAttempts: 0,
    });
    try {
      const kv = await new Kvm(pnc).open(presenceBucket(space));
      const entries = await lastKvEntries(kv, sleeperKey);
      const row = JSON.parse(new TextDecoder().decode(entries[0]!.value));
      check("a peer reads the record back as status `asleep`", row.status === "asleep", row);
      check("the record carries the sleeping lifecycleUid", row.lifecycleUid === sleeperUid, row);
    } finally {
      await pnc.drain().catch(() => {});
      await pnc.close().catch(() => {});
    }
  }

  console.log("confinement: every other surface is broker-DENIED (cell 10 refusal set):");
  check("write ANOTHER ACTOR's presence key DENIED",
    await tryPublish(keeperCreds, presenceAsleepKeySubject(space, DEV_OWNER, foreign.id), keeperId.id) === "denied");
  check("native KV delete on ANOTHER ACTOR's presence key DENIED", foreignKvDeleteDenied);
  check("write ANOTHER OWNER's presence key DENIED",
    await tryPublish(keeperCreds, presenceAsleepKeySubject(space, FOREIGN_OWNER, foreign.id), keeperId.id) === "denied");
  check("write the presence bucket WILDCARD DENIED (never a standing bucket row)",
    await tryPublish(keeperCreds, `$KV.${presenceBucket(space)}.>`, keeperId.id) === "denied");
  check("write the presence bucket PREFIX key DENIED",
    await tryPublish(keeperCreds, `$KV.${presenceBucket(space)}.${DEV_OWNER}`, keeperId.id) === "denied");
  check("publish a CHAT message DENIED (not a participant)",
    await tryPublish(keeperCreds, chatSubject(space, DEV_OWNER, keeperId.id, "general"), keeperId.id) === "denied");
  check("publish a DM DENIED (no messaging row)",
    await tryPublish(keeperCreds, unicastSubject(space, DEV_OWNER, foreign.id, DEV_OWNER, keeperId.id), keeperId.id) === "denied");
  check("publish an ANYCAST request DENIED",
    await tryPublish(keeperCreds, anycastSubject(space, "worker", DEV_OWNER, keeperId.id), keeperId.id) === "denied");
  check("native-subscribe a peer's DM lane DENIED",
    await trySubscribe(keeperCreds, keeperId.id, `cotal.${space}.inst.>`) === "denied");
  check("native-subscribe the CHAT plane DENIED",
    await trySubscribe(keeperCreds, keeperId.id, `cotal.${space}.chat.>`) === "denied");
  check("native-subscribe the presence bucket $KV.> DENIED",
    await trySubscribe(keeperCreds, keeperId.id, `$KV.${presenceBucket(space)}.>`) === "denied");
  check("native-subscribe ANOTHER connection's _INBOX_<other>.> DENIED",
    await trySubscribe(keeperCreds, keeperId.id, `_INBOX_${foreign.id}.>`) === "denied");
  check("create a presence WATCH consumer DENIED (no roster read)",
    await tryPublish(keeperCreds, `$JS.API.CONSUMER.CREATE.${PKV}.oc_keeper_probe_1`, keeperId.id) === "denied");
  check("CONSUMER.INFO on the presence bucket DENIED (no watch surface in this step)",
    await tryPublish(keeperCreds, `$JS.API.CONSUMER.INFO.${PKV}.oc_keeper_probe_1`, keeperId.id) === "denied");
  check("DIRECT.GET the presence bucket DENIED (reads no roster)",
    await tryPublish(keeperCreds, `$JS.API.DIRECT.GET.${PKV}`, keeperId.id) === "denied");
  check("STREAM.INFO the presence bucket DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.INFO.${PKV}`, keeperId.id) === "denied");
  {
    const victim = newIdentity();
    const victimUid = mintLifecycleUid();
    const dmD = dmDurable(DEV_OWNER, victim.id, victimUid);
    const pnc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(provCreds)),
      inboxPrefix: `_INBOX_${provId.id}`,
      maxReconnectAttempts: 0,
    });
    try {
      await pnc.request(
        `$JS.API.CONSUMER.CREATE.${DM}.${dmD}`,
        new TextEncoder().encode(JSON.stringify({
          stream_name: DM,
          config: { name: dmD, filter_subject: `cotal.${space}.inst.${DEV_OWNER}.${victim.id}.>`, ack_policy: "explicit" },
        })),
        { timeout: 2000 },
      );
      check("MSG.NEXT a DM durable DENIED (never consumes)",
        await tryPublish(keeperCreds, `$JS.API.CONSUMER.MSG.NEXT.${DM}.${dmD}`, keeperId.id) === "denied");
      check("CONSUMER.INFO a DM durable DENIED",
        await tryPublish(keeperCreds, `$JS.API.CONSUMER.INFO.${DM}.${dmD}`, keeperId.id) === "denied");
      check("ACK a DM durable DENIED (never replies or acks)",
        await tryPublish(keeperCreds, `$JS.ACK.${DM}.${dmD}.1`, keeperId.id) === "denied");
    } finally {
      await pnc.drain().catch(() => {});
      await pnc.close().catch(() => {});
    }
  }
  check("JetStream STREAM.DELETE on the presence stream DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.DELETE.${PKV}`, keeperId.id) === "denied");
  check("JetStream STREAM.PURGE on the presence stream DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.PURGE.${PKV}`, keeperId.id) === "denied");
  check("JetStream STREAM.UPDATE on the presence stream DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.UPDATE.${PKV}`, keeperId.id) === "denied");
  check("JetStream STREAM.MSG.DELETE on the presence stream DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.MSG.DELETE.${PKV}`, keeperId.id) === "denied");

  console.log("mint pin validation (fail loud, never fall back or widen):");
  check("mint without opts.presenceKeeper REFUSED",
    await rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", {})));
  const emptyPinFieldsRefused = (await Promise.all([
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: "", actor: sleeper.id, lifecycleUid: sleeperUid } })),
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: "", lifecycleUid: sleeperUid } })),
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: sleeper.id, lifecycleUid: "" } })),
  ])).every(Boolean);
  check("mint with empty owner, actor, or lifecycleUid REFUSED", emptyPinFieldsRefused);
  const wildcardPinTokensRefused = (await Promise.all([
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: "*", actor: sleeper.id, lifecycleUid: sleeperUid } })),
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: ">", lifecycleUid: sleeperUid } })),
    rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: `${sleeper.id}.extra`, lifecycleUid: sleeperUid } })),
  ])).every(Boolean);
  check("mint with wildcard or dot owner/actor token REFUSED", wildcardPinTokensRefused);
  check("mint with a malformed lifecycleUid REFUSED",
    await rejectsCall(() => mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: sleeper.id, lifecycleUid: "not-a-uid!" } })));
} finally {
  await killAndAwaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

console.log(`presence-keeper cell 10: ${pass}/${EXPECTED_PASS} passed, ${fail} failed`);
if (fail !== 0 || pass !== EXPECTED_PASS) process.exitCode = 1;
assert.equal(fail, 0, `presence-keeper cell 10 had ${fail} failed checks`);
assert.equal(pass, EXPECTED_PASS, `presence-keeper cell 10 ran ${pass} checks, expected ${EXPECTED_PASS}`);
