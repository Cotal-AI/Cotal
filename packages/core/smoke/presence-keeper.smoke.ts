/**
 * Cell 10 — the presence-keeper credential, static-auth half of sleep & wake step 4
 * (#10952, design docs/design/sleep-and-wake.md §2 and §8 cell 10).
 *
 * Boots its own JWT-auth nats-server, provisions the space the real way (provisioner →
 * `setupSpaceStreams`), mints a `presence-keeper` credential for ONE sleeping agent, and proves
 * both halves of its one job against the broker, not a handler:
 *
 *   - WRITES: the keeper publishes `status: "asleep"` on EXACTLY its target agent's presence key
 *     (a KV put is a publish to the key's own subject), and a real peer reads the record back as
 *     `asleep`.
 *   - CONFINEMENT: the same credential is broker-DENIED on every other presence key (another
 *     actor, another owner, the bucket wildcard), every message plane (chat publish, DM
 *     publish), every consumer verb (create/info/next on the presence bucket's watch surface and
 *     on a DM durable), and the JetStream admin verbs beyond the read it needs. The keeper is
 *     not an agent credential: no chat, DM, role, or endpoint rail row exists to allow.
 *   - TTL: the mint is bounded — a one-shot one-hour default, inspected through the same
 *     lifetime matrix the mint reads.
 *
 * Run: pnpm smoke:presence-keeper (needs nats-server on PATH)
 */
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
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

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

const space = `keeper-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

/** Publish `subject` as a request from a connection on `creds`. An Authorization Violation ⇒
 *  DENIED (the broker refused the publish); anything else (No Responders / timeout / a JetStream
 *  API reply) ⇒ ALLOWED (the publish itself was accepted). The `inboxPrefix` matches the cred's
 *  `_INBOX_<id>.>` subscribe row so the reply side is never the gate — the publish is. */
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

  // The space the real way: `cotal up` pre-creates the streams + buckets under a privileged cred.
  const provId = newIdentity();
  const provCreds = await mintCreds(auth, provId, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });

  // The sleeping agent: a provisioned identity with a live lifecycle, whose process has ended.
  // The keeper is minted by the holding Manager (static auth), not by the agent.
  const sleeper = newIdentity();
  const sleeperUid = mintLifecycleUid();
  const foreign = newIdentity();
  const FOREIGN_OWNER = "someoneelse";

  // ---- the mint: opts.presenceKeeper pins the ONE sleeping agent this credential may keep ----
  const keeperId = newIdentity();
  const keeperCreds = await mintCreds(auth, keeperId, "presence-keeper", {
    presenceKeeper: { owner: DEV_OWNER, actor: sleeper.id, lifecycleUid: sleeperUid },
  });

  console.log("lifetime classification (the frozen matrix the mint reads):");
  const lifetime = CREDENTIAL_LIFETIMES["presence-keeper"];
  check("one-shot class", lifetime?.class === "one-shot", lifetime);
  check("one-hour default TTL", lifetime?.defaultTtlSeconds === 3600, lifetime);

  const key = presenceAsleepKeySubject(space, DEV_OWNER, sleeper.id);
  check("subject builder: $KV.<presence bucket>.<owner>.<actor>",
    key === `$KV.${presenceBucket(space)}.${principalKey(DEV_OWNER, sleeper.id).key}`, key);

  console.log("the keeper writes `asleep` on EXACTLY its target key (a KV put is a publish):");
  const asleepAt = Date.now();
  const asleepRow = JSON.stringify({
    card: { id: principalKey(DEV_OWNER, sleeper.id).key, name: "sleeper", kind: "agent" },
    status: "asleep",
    sleep: { at: asleepAt },
    lifecycleUid: sleeperUid,
    ts: asleepAt,
  });
  const putOutcome = await tryPublish(keeperCreds, key, keeperId.id);
  check("publish own target key ALLOWED", putOutcome === "allowed", putOutcome);

  // A real write through the KV API (a put publishes to the key's own subject — the same exact
  // grant the publish probe proved), read back by a peer.
  {
    const knc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(keeperCreds)),
      inboxPrefix: `_INBOX_${keeperId.id}`,
      maxReconnectAttempts: 0,
    });
    try {
      const kv = await new Kvm(knc).open(presenceBucket(space));
      await kv.put(principalKey(DEV_OWNER, sleeper.id).key, new TextEncoder().encode(asleepRow));
      check("KV put on the target key succeeds (asleep record written)", true);
    } catch (e) {
      check("KV put on the target key succeeds (asleep record written)", false, (e as Error).message);
    } finally {
      await knc.drain().catch(() => {});
    }
  }
  {
    // The peer: an `operator`-cred connection (the human-CLI read surface: DIRECT.GET on the
    // presence bucket is the §6 roster read) reads the sleeper's record back.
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
      // The §6 on-demand roster read: the batched Direct Get a peer (or the manager's `ps`) makes.
      const entries = await lastKvEntries(kv, principalKey(DEV_OWNER, sleeper.id).key);
      const row = JSON.parse(new TextDecoder().decode(entries[0]!.value));
      check("a peer reads the record back as status `asleep`", row.status === "asleep", row);
      check("the record carries the sleeping lifecycleUid", row.lifecycleUid === sleeperUid, row);
    } catch (e) {
      check("a peer reads the record back as status `asleep`", false, (e as Error).message);
    } finally {
      await pnc.drain().catch(() => {});
    }
  }

  console.log("confinement: every other surface is broker-DENIED (cell 10's refusal set):");
  check("write ANOTHER ACTOR's presence key DENIED",
    await tryPublish(keeperCreds, presenceAsleepKeySubject(space, DEV_OWNER, foreign.id), keeperId.id) === "denied");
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
  check("create a presence WATCH consumer DENIED (no roster read)",
    await tryPublish(keeperCreds, `$JS.API.CONSUMER.CREATE.${PKV}.oc_keeper_probe_1`, keeperId.id) === "denied");
  check("CONSUMER.INFO on the presence bucket DENIED (no watch surface in this step)",
    await tryPublish(keeperCreds, `$JS.API.CONSUMER.INFO.${PKV}.oc_keeper_probe_1`, keeperId.id) === "denied");
  check("DIRECT.GET the presence bucket DENIED (reads no roster)",
    await tryPublish(keeperCreds, `$JS.API.DIRECT.GET.${PKV}`, keeperId.id) === "denied");
  check("STREAM.INFO the presence bucket DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.INFO.${PKV}`, keeperId.id) === "denied");
  {
    // A DM durable that exists: create one through the provisioner with the raw JetStream API
    // (the manager's provision path shape), then aim the keeper at its bind verbs. All three
    // must be denied: the keeper never consumes or replies.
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
    }
  }
  check("STREAM.DELETE the presence bucket DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.DELETE.${PKV}`, keeperId.id) === "denied");
  check("STREAM.PURGE the presence bucket DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.PURGE.${PKV}`, keeperId.id) === "denied");
  check("STREAM.UPDATE the presence bucket DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.UPDATE.${PKV}`, keeperId.id) === "denied");
  check("STREAM.MSG.DELETE a presence record DENIED",
    await tryPublish(keeperCreds, `$JS.API.STREAM.MSG.DELETE.${PKV}`, keeperId.id) === "denied");

  console.log("the mint refuses its own misconfigurations (fail loud, never a wider grant):");
  let threw = false;
  try { await mintCreds(auth, newIdentity(), "presence-keeper", {}); }
  catch { threw = true; }
  check("mint without opts.presenceKeeper REFUSED", threw);
  threw = false;
  try { await mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: sleeper.id, lifecycleUid: "not-a-uid!" } }); }
  catch { threw = true; }
  check("mint with a malformed lifecycleUid REFUSED", threw);

  console.log(`presence-keeper cell 10: ${pass} passed, ${fail} failed`);
} finally {
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
}
