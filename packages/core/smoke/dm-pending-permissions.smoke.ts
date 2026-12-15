/**
 * The three rows a DM pending counter needs, measured on a real JWT broker before any product uses them.
 *
 * The credential here is built by hand from three rows and no others, so nothing in the product's permission code is
 * involved: publish `$JS.API.INFO`, publish `$JS.API.CONSUMER.INFO.<DM stream>.<one seat's durable>`, and subscribe
 * to the connection's own reply inbox. The durable name comes from dmDurable, never from a literal. The suite shows
 * what those rows allow (the pending count of that one durable, and nothing created by asking) and what they refuse
 * (another seat's durable, another lifecycle of the same seat, taking or acknowledging a message, creating or
 * deleting a consumer, reading the stream, and any other subscription).
 *
 * Every line is a fixed label with PASS, FAIL or NOT REACHED, and a total. It never prints a message body. A PASS
 * line may carry the whole numbers its cell measured (the pending count of the two messages this suite publishes,
 * the acknowledgement count, the error code of the absent durable), so the count can be read and not only trusted.
 * A fault in a step a line needs before it can ask its question is NOT REACHED, never FAIL.
 *
 * What it does not show: the product's profile, its lifetime, or who may be given the credential.
 *
 * Run: pnpm smoke:dm-pending-permissions   (needs nats-server on PATH; boots its own broker)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, emitSentinel, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  DEV_OWNER, createSpaceAuth, dmDurable, dmDurableConfig, dmStream, isConsumerNotFound, isPermissionDenied, isReachable, mintCreds,
  mintLifecycleUid, newIdentity, serverConfig, setupSpaceStreams, unicastSubject,
  type Identity,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const enc = new TextEncoder(), dec = new TextDecoder();

const LABELS = [
  "CONTROL the account INFO row answers",
  "INFO on the seat's own durable answers with the pending count after a DM is published",
  "asking for the count creates no consumer",
  "INFO on another seat's durable is refused",
  "INFO on another lifecycle of the same seat is refused",
  "MSG.NEXT is refused and takes nothing",
  "ACK is refused",
  "consumer create, pull, is refused and creates nothing",
  "consumer create, push, is refused and creates nothing",
  "consumer delete is refused and the durable stays",
  "STREAM.INFO is refused",
  "MSG.GET is refused",
  "DIRECT.GET is refused",
  "a subscription other than the own reply inbox is refused",
  "an absent durable answers not found and no consumer exists afterwards",
] as const;
type Label = (typeof LABELS)[number];
const seen = new Set<Label>();
let passed = 0, failed = 0, notReached = 0;
const report = (label: Label, state: "PASS" | "FAIL" | "NOT REACHED", reason?: string): void => {
  seen.add(label);
  console.log(`DMCOUNT ${label}: ${state}${reason === undefined ? "" : ` (${reason})`}`);
  if (state === "PASS") passed++; else if (state === "FAIL") failed++; else notReached++;
};
class NotReached extends Error { constructor(readonly step: string, message: string) { super(message); } }
/** Lower-case letters and spaces only, at most twelve words of at most twenty-four letters. */
function words(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/[^a-zA-Z ]/g, "").split(" ").filter(Boolean).slice(0, 12).map((w) => w.slice(0, 24)).join(" ");
}
async function setup<T>(step: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { throw new NotReached(step, words(error)); }
}
/** Whole numbers a cell measured, set while it runs and printed on its PASS line. Anything else is dropped. */
let measured: string[] = [];
const note = (name: string, value: unknown): void => { if (typeof value === "number" && Number.isInteger(value)) measured.push(`${name}=${value}`); };
async function cell(label: Label, run: () => Promise<boolean>): Promise<void> {
  measured = [];
  try { if (await run()) report(label, "PASS", measured.length ? measured.join(" ") : undefined); else report(label, "FAIL"); }
  catch (error) {
    if (error instanceof NotReached) report(label, "NOT REACHED", `step ${error.step}: ${error.message}`);
    else report(label, "FAIL", words(error));
  }
}

const space = `dmcount-${randomUUID().slice(0, 8)}`;
const DM = dmStream(space);
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

/** The counter credential: the three rows and no others, for one seat's one lifecycle. */
async function counterCreds(owner: string, actor: string, lifecycleUid: string): Promise<{ creds: string; id: string }> {
  const identity = newIdentity();
  const jwt = await encodeUser(
    "dm-pending-counter-rows",
    fromPublic(identity.id),
    fromPublic(auth.account.pub),
    {
      pub: { allow: ["$JS.API.INFO", `$JS.API.CONSUMER.INFO.${DM}.${dmDurable(owner, actor, lifecycleUid)}`] },
      sub: { allow: [`_INBOX_${identity.id}.>`] },
    },
    { signer: fromSeed(enc.encode(auth.account.signingSeed)) },
  );
  return { creds: dec.decode(fmtCreds(jwt, fromSeed(enc.encode(identity.seed)))), id: identity.id };
}

type Probe = { denied: boolean; reply?: Record<string, unknown> };
const isViolation = (text: string): boolean => /permission|authorization/i.test(text);
/** One request (or one cast) from a fresh connection. Denied means the broker said so; a timeout alone is not a denial. */
async function probe(held: { creds: string; id: string }, subject: string, body?: unknown): Promise<Probe> {
  const nc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc.encode(held.creds)), inboxPrefix: `_INBOX_${held.id}`, maxReconnectAttempts: 0 });
  let denied = false;
  void (async () => {
    for await (const s of nc.status()) if (isViolation(`${(s as { type?: string }).type ?? ""} ${(s as { data?: unknown }).data ?? ""}`)) denied = true;
  })().catch(() => {});
  const payload = body === undefined ? new Uint8Array(0) : enc.encode(JSON.stringify(body));
  try {
    const m = await nc.request(subject, payload, { timeout: 1500 });
    return { denied, reply: JSON.parse(dec.decode(m.data)) as Record<string, unknown> };
  } catch (error) {
    if (isPermissionDenied(error) || isViolation(String((error as Error)?.message ?? ""))) denied = true;
    else await wait(250);
    return { denied };
  } finally {
    await nc.drain().catch(() => {});
    await nc.close().catch(() => {});
  }
}
const refused = (p: Probe): boolean => p.denied && p.reply === undefined;
const errorCode = (p: Probe): number | undefined => (p.reply?.error as { code?: number } | undefined)?.code;

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(SERVERS); if (!up) await wait(200); }
  if (!up) throw new Error("the broker did not come up");
  const prov = newIdentity();
  const provCreds = await mintCreds(auth, prov, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });
  const pnc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc.encode(provCreds)), inboxPrefix: `_INBOX_${prov.id}`, maxReconnectAttempts: 0 });
  const jsm = await jetstreamManager(pnc, { checkAPI: false });
  // The provisioner holds CONSUMER.INFO and STREAM.INFO on the DM stream and no CONSUMER.LIST, so existence is read by name
  // and the number of consumers from the stream.
  const exists = async (name: string): Promise<boolean> => {
    try { await jsm.consumers.info(DM, name); return true; }
    catch (error) { if (isConsumerNotFound(error)) return false; throw error; }
  };
  const consumerCount = async (): Promise<number> => (await jsm.streams.info(DM)).state.consumer_count;

  const seat: Identity = newIdentity(), other: Identity = newIdentity();
  const seatUid = mintLifecycleUid(), otherUid = mintLifecycleUid(), nextUid = mintLifecycleUid(), absentUid = mintLifecycleUid();
  const own = dmDurable(DEV_OWNER, seat.id, seatUid);
  const foreign = dmDurable(DEV_OWNER, other.id, otherUid);
  const sibling = dmDurable(DEV_OWNER, seat.id, nextUid);
  const absent = dmDurable(DEV_OWNER, seat.id, absentUid);
  let published = 0;
  const ready = (async () => {
    try {
      for (const [actor, uid] of [[seat.id, seatUid], [other.id, otherUid], [seat.id, nextUid]] as const)
        await jsm.consumers.add(DM, dmDurableConfig(space, DEV_OWNER, actor, uid));
      const sender = newIdentity();
      const senderNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc.encode(await mintCreds(auth, sender, "operator"))), inboxPrefix: `_INBOX_${sender.id}`, maxReconnectAttempts: 0 });
      try {
        for (let i = 0; i < 2; i++) { senderNc.publish(unicastSubject(space, DEV_OWNER, seat.id, DEV_OWNER, sender.id), enc.encode("x")); published++; }
        await senderNc.flush();
      } finally { await senderNc.drain().catch(() => {}); await senderNc.close().catch(() => {}); }
      for (let i = 0; i < 50; i++) {
        if ((await jsm.consumers.info(DM, own)).num_pending === published) return;
        await wait(100);
      }
      throw new Error("the published messages did not reach the durable");
    } catch (error) { return error as Error; }
  })();
  const readySeat = async () => { const r = await ready; if (r instanceof Error) throw new NotReached("provision the seat and publish two DMs", words(r)); };
  const held = await counterCreds(DEV_OWNER, seat.id, seatUid);
  const info = (name: string) => `$JS.API.CONSUMER.INFO.${DM}.${name}`;
  const pending = async () => (await jsm.consumers.info(DM, own)).num_pending;

  await cell(LABELS[0], async () => {
    const p = await setup("ask the account INFO", () => probe(held, "$JS.API.INFO"));
    return !p.denied && p.reply !== undefined && p.reply.error === undefined;
  });

  await cell(LABELS[1], async () => {
    await readySeat();
    const present = await setup("read whether the own durable exists", () => exists(own));
    const p = await setup("ask INFO on the own durable", () => probe(held, info(own)));
    note("pending", p.reply?.num_pending);
    return !p.denied && p.reply?.num_pending === published && present;
  });

  await cell(LABELS[2], async () => {
    await readySeat();
    const before = await setup("read the consumer count", consumerCount);
    await setup("ask INFO on the own durable", () => probe(held, info(own)));
    await setup("ask INFO on an absent durable", () => probe(held, info(absent)));
    return before === (await setup("read the consumer count again", consumerCount)) && !(await setup("read whether the absent durable exists", () => exists(absent)));
  });

  await cell(LABELS[3], async () => {
    await readySeat();
    return refused(await setup("ask INFO on another seat's durable", () => probe(held, info(foreign))));
  });

  await cell(LABELS[4], async () => {
    await readySeat();
    return refused(await setup("ask INFO on the same seat's other lifecycle", () => probe(held, info(sibling))));
  });

  await cell(LABELS[5], async () => {
    await readySeat();
    const p = await setup("ask for the next message", () => probe(held, `$JS.API.CONSUMER.MSG.NEXT.${DM}.${own}`, { batch: 1, expires: 1_000_000_000 }));
    const after = await setup("read the durable", () => jsm.consumers.info(DM, own));
    note("pending", after.num_pending);
    note("ackpending", after.num_ack_pending);
    return refused(p) && after.num_pending === published && after.num_ack_pending === 0;
  });

  await cell(LABELS[6], async () => {
    await readySeat();
    return refused(await setup("publish an acknowledgement", () => probe(held, `$JS.ACK.${DM}.${own}.1.1.1.1.1`)));
  });

  const pullName = dmDurable(DEV_OWNER, seat.id, mintLifecycleUid());
  const pushName = dmDurable(DEV_OWNER, seat.id, mintLifecycleUid());
  await cell(LABELS[7], async () => {
    await readySeat();
    const config = { name: pullName, filter_subject: `cotal.${space}.inst.${DEV_OWNER}.${seat.id}.>`, ack_policy: "explicit" };
    const rows = await setup("ask for two pull creates", async () => [
      await probe(held, `$JS.API.CONSUMER.CREATE.${DM}.${pullName}`, { stream_name: DM, config }),
      await probe(held, `$JS.API.CONSUMER.DURABLE.CREATE.${DM}.${pullName}`, { stream_name: DM, config: { ...config, durable_name: pullName } }),
    ]);
    return rows.every(refused) && !(await setup("read whether the pull durable exists", () => exists(pullName)));
  });

  await cell(LABELS[8], async () => {
    await readySeat();
    const p = await setup("ask for a push create", () => probe(held, `$JS.API.CONSUMER.CREATE.${DM}.${pushName}`, {
      stream_name: DM,
      config: { name: pushName, deliver_subject: `_INBOX_${held.id}.push`, filter_subject: `cotal.${space}.inst.${DEV_OWNER}.${seat.id}.>`, ack_policy: "explicit" },
    }));
    return refused(p) && !(await setup("read whether the push durable exists", () => exists(pushName)));
  });

  await cell(LABELS[9], async () => {
    await readySeat();
    const p = await setup("ask to delete the own durable", () => probe(held, `$JS.API.CONSUMER.DELETE.${DM}.${own}`));
    const stays = await setup("read whether the own durable exists", () => exists(own));
    const left = await setup("read the pending count", pending);
    note("pending", left);
    return refused(p) && stays && left === published;
  });

  await cell(LABELS[10], async () => refused(await setup("ask STREAM.INFO", () => probe(held, `$JS.API.STREAM.INFO.${DM}`))));
  await cell(LABELS[11], async () => refused(await setup("ask MSG.GET", () => probe(held, `$JS.API.STREAM.MSG.GET.${DM}`, { seq: 1 }))));
  await cell(LABELS[12], async () => refused(await setup("ask DIRECT.GET", () => probe(held, `$JS.API.DIRECT.GET.${DM}`, { seq: 1 }))));

  await cell(LABELS[13], async () => {
    const subjects = [`cotal.${space}.inst.>`, `_INBOX_${newIdentity().id}.>`, `$JS.API.>`];
    const results = await setup("try three subscriptions", async () => {
      const out: boolean[] = [];
      for (const subject of subjects) {
        const nc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc.encode(held.creds)), inboxPrefix: `_INBOX_${held.id}`, maxReconnectAttempts: 0 });
        let denied = false;
        void (async () => { for await (const s of nc.status()) if (isViolation(`${(s as { type?: string }).type ?? ""} ${(s as { data?: unknown }).data ?? ""}`)) denied = true; })().catch(() => {});
        nc.subscribe(subject, { callback: (err) => { if (err) denied = true; } });
        await nc.flush().catch(() => { denied = true; });
        await wait(400);
        out.push(denied);
        await nc.drain().catch(() => {});
        await nc.close().catch(() => {});
      }
      return out;
    });
    return results.every(Boolean);
  });

  await cell(LABELS[14], async () => {
    const heldAbsent = await setup("mint the credential for an absent durable", () => counterCreds(DEV_OWNER, seat.id, absentUid));
    const p = await setup("ask INFO on the absent durable", () => probe(heldAbsent, info(absent)));
    note("code", errorCode(p));
    return !p.denied && errorCode(p) === 404 && !(await setup("read whether the absent durable exists", () => exists(absent)));
  });

  await pnc.drain().catch(() => pnc.close());
} catch (error) {
  console.log(`DMCOUNT rig stopped: ${words(error)}`);
} finally {
  await killAndAwaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
for (const label of LABELS) if (!seen.has(label)) report(label, "NOT REACHED", "the rig did not reach it");
console.log(`dm-pending-permissions: ${passed} passed, ${failed} failed, ${notReached} not reached`);
emitSentinel({ passed, failed: failed + notReached });
if (failed > 0 || notReached > 0) process.exitCode = 1;
