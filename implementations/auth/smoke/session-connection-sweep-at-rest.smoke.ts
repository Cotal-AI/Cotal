/**
 * What the session connection sweep costs an idle space, and that it still sees every receipt.
 * The real auth service and the real callout lane run for each of three spaces on one owned broker;
 * nothing connects, so no receipt exists at rest. A measuring client per space reads the JetStream
 * API audit advisory (`$JS.EVENT.ADVISORY.API`), which the broker publishes into the requesting
 * account for every API request it answers. The client is minted from the fixture's own data account
 * key, the way the other session smokes mint their evidence writer, so no system account and no
 * product grant is involved.
 *
 * Over a fixed 20 s it counts the sweep's reads per space and per client name and how many were
 * answered with an error, and prints one JSON line. The broker audits `STREAM.INFO` and every error
 * answer, but not a successful `STREAM.MSG.GET` (the server sends that reply without the API layer),
 * so a walk shows only as its closing "no message found" and a session row read shows only when the
 * row is missing. The reads of one live session row are therefore counted by wrapping the stream
 * manager's `getMessage` in this process, where both sweepers run, as the guards smoke does.
 * After the window it writes one malformed receipt and times how long the sweep takes to quarantine it.
 *
 * Cells: a pin of today's counts, a bound of at most two error answers per space at rest, the
 * liveness of the sweep, a live receipt that keeps the walk and the session read running every pass
 * until it is purged, and the sweep's own pass rule against a stubbed stream (steady, recreated,
 * lower sequence, failed read that is walked through). Replacement while a scan is paging has its
 * own suite, session-connection-sweep-incarnation.
 *
 * Run: tsx implementations/auth/smoke/session-connection-sweep-at-rest.smoke.ts   (nats-server on PATH)
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { DEV_OWNER, epAuthBucket, mintCreds, mintLifecycleUid, mintSessionId, newIdentity, sessionLedgerKey, sessionsBucket, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { userAuthStateDir } from "@cotal-ai/workspace";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
import { openCalloutLane, startAuthService } from "../src/index.js";
import type { NativeIssuance } from "../src/native-issuance.js";
import { recordSessionConnection, startSessionConnectionSweep } from "../src/session-connections.js";
import { ensurePinnedIdp } from "../src/store.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

const SPACES = 3;
const WINDOW_MS = 20_000;
const LIVENESS_BOUND_MS = 2_000;
const ADVISORY = "$JS.EVENT.ADVISORY.API";

type Kind = "info" | "walk" | "ledger";
interface Audit { subject: string; request?: string; response: string; client?: { name?: string } }
interface Read { at: number; kind: Kind; name: string; failed: boolean }

const sweepers = (space: string) => [`cotal:remote-manager-issuer:${space}`, `cotal:auth-replica-store:${space}`];

function tally(rows: Read[], space: string, from: number, to: number) {
  const mine = rows.filter((r) => r.at >= from && r.at < to && sweepers(space).includes(r.name));
  const out = {} as Record<Kind, { requests: number; errors: number; byName: Record<string, number> }>;
  for (const kind of ["info", "walk", "ledger"] as const) {
    const sel = mine.filter((r) => r.kind === kind);
    out[kind] = { requests: sel.length, errors: sel.filter((r) => r.failed).length, byName: Object.fromEntries(sweepers(space).map((n) => [n, sel.filter((r) => r.name === n).length])) };
  }
  return out;
}

const { check, finish } = createSuite();

async function stubbedPassRule(): Promise<void> {
  let created = "2026-01-01T00:00:00Z", lastSeq = 10, failInfo = false, walks = 0, infos = 0;
  const jsm = { streams: {
    info: async () => { infos++; if (failInfo) throw new Error("stub: stream info unavailable"); return { created, state: { last_seq: lastSeq } }; },
    getMessage: async () => { walks++; return null; },
  } } as unknown as JetStreamManager;
  const stop = startSessionConnectionSweep({ jsm, kv: {} as KV, space: "stub", secret: "stub", releaseWindowMs: 0,
    evict: async (principal) => ({ principal, kicked: 0, remaining: 0, verifiedGone: false, scanComplete: false }), canSweep: () => true, log: () => {} });
  try {
    await delay(3_500);
    const steady = { walks, infos };
    check("PASS-RULE a steady stream with no receipt is walked once, then only its position is read", steady.walks === 1 && steady.infos >= 3, steady);
    created = "2026-01-02T00:00:00Z";
    await delay(1_600);
    check("PASS-RULE a recreated stream (same last sequence) is walked again", walks === 2, { walks });
    lastSeq = 5;
    await delay(1_600);
    check("PASS-RULE a lower last sequence is walked again", walks === 3, { walks });
    failInfo = true;
    for (const end = Date.now() + 4_000; walks === 3 && Date.now() < end;) await delay(50);
    check("PASS-RULE a pass whose position read failed still walks", walks === 4, { walks });
    failInfo = false;
    const afterFailure = walks;
    await delay(2_600);
    check("PASS-RULE the first pass after a failed position read walks once more, though the position did not move, then settles", walks === afterFailure + 1, { walks, afterFailure });
  } finally { await stop(); }
}

await stubbedPassRule();

const fx = await startHostedAuthFixture("sweep-rest", SPACES);
const root = join(fx.dir, "root");
mkdirSync(root);
const closers: Array<() => Promise<unknown>> = [];
let restoreGetMessage = (): void => {};

async function attachCounter(a: HostedAuthAccount, sink: Read[]): Promise<AuthorityClient> {
  const client = await openAuthorityClient({
    server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! },
    label: `sweep-measure:${a.space}`, grants: (id) => ({ publish: [">"], subscribe: [ADVISORY, `_INBOX_${id}.>`] }), log: () => {},
  });
  closers.push(() => client.close());
  const auth = `KV_${epAuthBucket(a.space)}`, sessions = `KV_${sessionsBucket(a.space)}`;
  client.nc.subscribe(ADVISORY, {
    callback: (err, m) => {
      if (err) return;
      try {
        const audit = m.json<Audit>();
        const kind: Kind | undefined = audit.subject === `$JS.API.STREAM.INFO.${auth}` ? "info"
          : audit.subject === `$JS.API.STREAM.MSG.GET.${auth}` && audit.request?.includes(".sessionconn.>") ? "walk"
          : audit.subject === `$JS.API.STREAM.MSG.GET.${sessions}` ? "ledger" : undefined;
        if (kind) sink.push({ at: Date.now(), kind, name: audit.client?.name ?? "(unnamed)", failed: "error" in (JSON.parse(audit.response) as object) });
      } catch { /* an advisory that does not parse is not a sweep request */ }
    },
  });
  await client.nc.flush();
  return client;
}

async function startSpace(a: HostedAuthAccount): Promise<void> {
  const stateDir = userAuthStateDir(root, a.space);
  mkdirSync(stateDir, { recursive: true });
  ensurePinnedIdp(stateDir, "http://127.0.0.1:1/api/auth");
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  const service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "fixture-primary" }, space: a.space,
    servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir });
  closers.push(() => service.close());
  const lane = await openCalloutLane({ space: a.space, server: fx.servers, root, secrets: a.store, log: () => {} });
  closers.push(() => lane.close());
}

async function reconcileLatency(client: AuthorityClient, space: string): Promise<{ reconciled: boolean; ms: number }> {
  const kv = await new Kvm(client.nc).open(epAuthBucket(space));
  const key = `sessionconn.${newIdentity().id}`;
  await kv.create(key, "not-json");
  const wrote = performance.now();
  for (;;) {
    const entry = await kv.get(key);
    const ms = performance.now() - wrote;
    if (!entry || entry.operation !== "PUT") return { reconciled: true, ms };
    if (ms > 10_000) return { reconciled: false, ms };
    await delay(25);
  }
}

/** One signed receipt for a session that stays active, written the way the callout writes it. The
 *  broker connection it names does not exist, which is fine while the session is live: nothing is
 *  evicted for a session that has not ended. */
async function liveReceipt(client: AuthorityClient, a: HostedAuthAccount): Promise<{ sessionSubject: string; state: () => Promise<string>; purge: () => Promise<void> }> {
  const identity = newIdentity(), sessionId = mintSessionId(), uid = mintLifecycleUid(), actor = "sweep_rest";
  const sessions = await new Kvm(client.nc).open(sessionsBucket(a.space));
  await sessions.create(sessionLedgerKey(sessionId), JSON.stringify({ sessionId, holder: { principal: `${DEV_OWNER}.${actor}`, lifecycleUid: uid }, state: "active", exp: Date.now() + 600_000 }));
  const kv = await new Kvm(client.nc).open(epAuthBucket(a.space));
  const issuance = { userNkey: identity.id, token: { owner: DEV_OWNER, act: { actor, lifecycleUid: uid, view: "session-caller", session: { sessionId } } },
    connection: { serverId: `N${"A".repeat(55)}`, cid: 1 } } as NativeIssuance;
  await recordSessionConnection(kv, issuance, { jsm: await jetstreamManager(client.nc), space: a.space, secret: a.auth.account.signingSeed! });
  const key = `sessionconn.${identity.id}`;
  return {
    sessionSubject: `$KV.${sessionsBucket(a.space)}.${sessionLedgerKey(sessionId)}`,
    state: async () => (await kv.get(key))?.operation ?? "absent",
    purge: async () => { await kv.purge(key); },
  };
}

try {
  const rows: Read[][] = fx.accounts.map(() => []);
  const counters: AuthorityClient[] = [];
  for (const [i, a] of fx.accounts.entries()) {
    await startSpace(a);
    counters.push(await attachCounter(a, rows[i]!));
  }
  await delay(3_000);
  const t0 = Date.now();
  await delay(WINDOW_MS);
  const t1 = Date.now();
  const perSpace = fx.accounts.map((a, i) => ({ space: a.space, total: tally(rows[i]!, a.space, t0, t1) }));
  const liveness = await reconcileLatency(counters[0]!, fx.accounts[0]!.space);

  const last = fx.accounts.length - 1, lastSpace = fx.accounts[last]!, lastRows = rows[last]!;
  const receipt = await liveReceipt(counters[last]!, lastSpace);
  const probe = await jetstreamManager(counters[last]!.nc);
  const streamsProto = Object.getPrototypeOf(probe.streams) as { getMessage: typeof probe.streams.getMessage };
  const realGetMessage = streamsProto.getMessage;
  const sessionReads: number[] = [];
  streamsProto.getMessage = async function (stream, query) {
    if ((query as { last_by_subj?: string }).last_by_subj === receipt.sessionSubject) sessionReads.push(Date.now());
    return realGetMessage.call(this, stream, query);
  };
  restoreGetMessage = () => { streamsProto.getMessage = realGetMessage; };
  const readsIn = (from: number, to: number) => sessionReads.filter((at) => at >= from && at < to).length;
  const held0 = Date.now();
  await delay(5_000);
  const held1 = Date.now();
  const held = tally(lastRows, lastSpace.space, held0, held1);
  const heldState = await receipt.state();
  const heldSessionReads = readsIn(held0, held1);
  await receipt.purge();
  await delay(3_000);
  const quiet0 = Date.now();
  await delay(4_000);
  const quiet1 = Date.now();
  const quiet = tally(lastRows, lastSpace.space, quiet0, quiet1);
  const quietSessionReads = readsIn(quiet0, quiet1);
  const perPass = (t: typeof held) => Object.fromEntries(sweepers(lastSpace.space).map((n) => [n, t.walk.byName[n]! / Math.max(1, t.info.byName[n]!)]));
  console.log(JSON.stringify({ sweepAtRest: { windowMs: t1 - t0, liveness, perSpace,
    heldReceipt: { windowMs: held1 - held0, receiptKeyAtEnd: heldState, sessionRowReads: heldSessionReads, walkRequestsPerPass: perPass(held), ...held },
    afterPurge: { windowMs: quiet1 - quiet0, receiptKeyAtEnd: await receipt.state(), sessionRowReads: quietSessionReads, walkRequestsPerPass: perPass(quiet), ...quiet } } }));

  // The chat sweep rewrites its cursor in the auth stream every 60 s, which moves the position and
  // earns each sweeper one walk. A walk with no receipt is one request, so up to 4 per space is rest.
  const errorsOf = (s: (typeof perSpace)[number]) => s.total.info.errors + s.total.walk.errors + s.total.ledger.errors;
  check("PIN: an idle space is read by two named sweepers about once a second each, as 34 to 44 position reads in 20 s, every one answered 200, with at most 4 walks",
    perSpace.every((s) => s.total.info.requests >= 34 && s.total.info.requests <= 44 && s.total.info.errors === 0 && Object.values(s.total.info.byName).every((n) => n >= 17) && s.total.walk.requests <= 4),
    perSpace.map((s) => ({ info: s.total.info, walk: s.total.walk })));
  check("FUTURE-BOUND: at rest, at most 2 error answers per space in 20 s", perSpace.every((s) => errorsOf(s) <= 2), perSpace.map(errorsOf));
  check(`LIVENESS: a session connection row written after the window is reconciled within ${LIVENESS_BOUND_MS} ms`,
    liveness.reconciled && liveness.ms <= LIVENESS_BOUND_MS, liveness);
  check("HELD RECEIPT: while a receipt is live and unquarantined, the two sweepers read its session row at least 6 times in 5 s and each walks at least 3 times (its closing answer is the one audited request of a walk)",
    heldState === "PUT" && heldSessionReads >= 6 && Object.values(held.walk.byName).every((n) => n >= 3), { heldState, heldSessionReads, walk: held.walk });
  check("PURGED RECEIPT: 3 s after the receipt is purged, a 4 s window holds no read of its session row, at most 4 walks, and still reads the position",
    quietSessionReads === 0 && quiet.walk.requests <= 4 && Object.values(quiet.info.byName).every((n) => n >= 3), { quietSessionReads, quiet });
} finally {
  restoreGetMessage();
  for (const close of closers.reverse()) await close().catch(() => {});
  await fx.close();
}
finish();
