import { drainAndClose } from "./connection-cleanup.js";
/**
 * BROKER-BACKED LIVE CONNECTION EVICTION.
 *
 * Revocation has two halves. DENY-NEW (ledger revoke, cred expiry, stripped signer, ACL removal)
 * stops the next exchange/connect — but a client that is ALREADY connected with a still-valid JWT
 * keeps its live core subscriptions until that JWT expires. KILL-LIVE closes that window now:
 * `$SYS.REQ.SERVER.<serverID>.KICK {cid}` disconnects one live client by connection id.
 *
 * This module is the kill-live primitive and its two credentials, kept deliberately small (the
 * simplicity-lane shape: one eviction path, not a parallel subsystem):
 *  - the OBSERVER read (account CONNZ, `auth:true`) projected to `{cid, serverId, principal}` — a
 *    DIFFERENT projection than the membership feed's channel-folding (it keeps cid+serverId, which
 *    the feed discards), so it is its own tiny scan, not duplicated filtering;
 *  - the kill: `evictPrincipal(observerConn, evictorConn, accountId, principal)` = scan → KICK each
 *    matching cid on the SERVER THE CID CAME FROM → re-scan to verify, bounded, structured.
 *
 * Two credentials by design (never one broad sys user that both enumerates and kills):
 *  - the existing `membership-observer` (CONNZ-read only) does discovery;
 *  - a NEW kick-only evictor (`$SYS.REQ.SERVER.*.KICK` and nothing else) does the kill.
 * Both are system-account users mintable ONLY at the `up` that provisions the account (the trust
 * record carries no $SYS signing seed) — so the evictor is a standing, high-power, renewable credential,
 * classified with the observer, surfaced by the stale-auth diagnostics when absent.
 *
 * SEMANTICS, stated in the result (never inferred):
 *  - KICK has NO per-cid ack, so success is proven only by a re-scan showing the principal gone.
 *  - A PARTIAL/unavailable CONNZ read is `verifiedGone:false` with `scanComplete:false` — NEVER a
 *    silent success (the membership feed's truthium rule; a caller/flip gate stays blocked).
 *  - "principal not currently live" is a no-op SUCCESS (`kicked:0, remaining:0, verifiedGone:true`)
 *    — idempotent, so repair/doctor tooling never needs "already gone" special-casing.
 *  - This is ALWAYS paired with a committed deny-new by the caller: a kicked client reconnects with
 *    a fresh cid until its cred dies, so an evict-only loop would chase churn. The name says so.
 */
import { randomUUID } from "node:crypto";
import { fromPublic } from "@nats-io/nkeys";
import { credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { dialerFor } from "./endpoint.js";
import { credsClaims, isAccountNkey, isUserNkey } from "./identity.js";
import { standaloneConnectOpts } from "./standalone-connect.js";
import { accountCensusInboxPrefix, connzRequestSubject, isPrincipalOwnerToken, parsePrincipalKey, principalFromConnz, serverKickSubject, MEMBERSHIP_INBOX_PREFIX } from "./subjects.js";

const enc = (s: string) => new TextEncoder().encode(s);
const MAX_PAGES = 64; // fan-out pagination guard (mirrors the membership feed's under-report ceiling)

/** One live connection, projected for eviction: which server holds it (KICK is per-server) and its
 *  attributed principal (the callout/mint-stamped `principal:` tag — NEVER the ephemeral nkey). */
interface LiveConn extends KickTarget {
  cid: number;
  serverId: string;
  principal: string;
  /** The user key it authenticated with, when CONNZ reports one (a static credential's `authorized_user`). */
  userNkey?: string;
}

interface ConnzConn {
  cid?: number;
  tags?: string[];
  /** For a CALLOUT-minted user this carries the principal NAME-form (the JWT name); for a static
   *  user it's the ephemeral nkey. {@link principalFromConnz} disambiguates. */
  authorized_user?: string;
}
interface ConnzReply {
  /** The responding server's self-description envelope (`ServerAPIResponse.server`). `cluster` is
   *  the server's OWN topology declaration: set (config-named or dynamically generated) whenever
   *  clustering is configured, absent only for a standalone process — the plane-reclaim
   *  discriminator (SPEC 13.13) reads it, never inferring topology from who happened to reply. */
  server?: { id?: string; name?: string; cluster?: string };
  data?: { server_id?: string; total?: number; offset?: number; num_connections?: number; connections?: ConnzConn[] };
  /** `ServerAPIResponse.error` — a reply carrying it is a FAILED request, never an empty page. */
  error?: unknown;
}

function hasConnzPage(reply: ConnzReply | null): reply is ConnzReply & { data: { connections: ConnzConn[]; total: number } } {
  const data = reply?.data;
  return reply?.error === undefined && Array.isArray(data?.connections) &&
    typeof data.total === "number" && Number.isSafeInteger(data.total) && data.total >= 0;
}

/** The structured outcome of an eviction attempt — every field a repair/flip gate reads to decide
 *  "done" vs "blocked". `verifiedGone` is the ONLY success signal; it is true only when a COMPLETE
 *  re-scan found zero live cids for the principal. */
export interface EvictionResult {
  principal: string;
  /** cids KICKed across all servers this attempt. */
  kicked: number;
  /** cids still live for the principal after the verify deadline (0 with `verifiedGone` = success). */
  remaining: number;
  /** True iff a COMPLETE re-scan proved the principal has no live connection. Partial/failed scans
   *  are false — a caller must treat false as "not verified", never "probably fine". */
  verifiedGone: boolean;
  /** False if any CONNZ round under-reported (no responder, pagination truncation) — the result is
   *  UNKNOWN, not success, even if `kicked` > 0. */
  scanComplete: boolean;
  /** Human-readable per-attempt note (scan errors, deadline hit) for the daemon log / doctor. */
  note?: string;
}

/** Options bounding the scan→kick→re-scan loop. Defaults suit a local single-server broker; the
 *  cluster case widens the settle window. */
export interface EvictOptions {
  /** Restrict eviction to these broker-authenticated connection coordinates, in addition to principal. */
  connections?: readonly KickTarget[];
  /** Exclude the current holder's own connections from a sweep of its service identity. */
  keepConnections?: readonly KickTarget[];
  /** Restrict eviction to connections authenticated with one of these user keys, in addition to
   *  principal. A superseded credential and its successor share a principal; only the key tells them
   *  apart, so a takeover evicts by key and leaves the successor connected (SPEC 13.1). */
  userKeys?: readonly string[];
  /** How many verify re-scans to attempt before reporting `remaining` (default 3). */
  maxVerifyRounds?: number;
  /** Per-CONNZ-round settle window in ms after the last reply (default 250). */
  settleMs?: number;
  /** Hard per-round ceiling in ms (default 2000). */
  maxWaitMs?: number;
  pageLimit?: number;
}

/** Scan this account's live connections, projected to `{cid, serverId, principal}`. Returns
 *  `complete:false` when any round under-reported — zero replies (broker unreachable/denied), a
 *  MAX_PAGES truncation, an API error or a malformed page — so a caller never mistakes a partial
 *  read for "no such connection". */
async function scanLive(
  observerConn: NatsConnection,
  accountId: string,
  opts: Required<Pick<EvictOptions, "settleMs" | "maxWaitMs" | "pageLimit">>,
): Promise<{ conns: LiveConn[]; complete: boolean }> {
  const conns: LiveConn[] = [];
  let gotAnyReply = false;
  let truncated = false;
  let malformed = false;
  const sweep = randomUUID(); // per-sweep reply-inbox nonce: concurrent sweeps must never cross-talk
  let seq = 0;
  // See the lost-page check below: servers that owe a page after the previous round.
  let owed = new Set<string>();
  let lostPage = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * opts.pageLimit;
    const replies = await connzRound(observerConn, accountId, offset, opts, sweep, seq++);
    if (replies.length) gotAnyReply = true;
    let fullPageSomewhere = false;
    const deliveredThisRound = new Set<string>();
    const owesAfterThisRound = new Set<string>();
    for (const r of replies) {
      if (!hasConnzPage(r)) {
        malformed = true;
        continue;
      }
      const { connections, total } = r.data;
      const serverId = r.data.server_id ?? r.server?.id;
      if (typeof serverId !== "string" || serverId.length === 0) {
        malformed = true;
        continue;
      }
      for (const c of connections) {
        // Attribute across BOTH cred shapes — a callout user surfaces its principal as the
        // `authorized_user` name-form (no tags), a static user surfaces the `principal:` tag.
        const principal = principalFromConnz(c, { allowPlatform: true });
        if (!principal) continue; // un-attributable (infra/open/nkey) — not a target, safe to ignore
        if (typeof c.cid !== "number") {
          // An ATTRIBUTABLE connection with no usable cid can't be KICK-routed — same fail-closed
          // posture as a missing server id: mark the scan incomplete so a still-live-but-unkickable
          // target is never read as "gone". (A non-attributable row without a cid is just infra.)
          malformed = true;
          continue;
        }
        conns.push({ cid: c.cid, serverId, principal, ...(isUserNkey(c.authorized_user) ? { userNkey: c.authorized_user } : {}) });
      }
      // Same progress rule as `livenessSweep`: answering is not delivering (see there).
      if (connections.length > 0 || offset >= total) deliveredThisRound.add(serverId);
      if (connections.length >= opts.pageLimit && offset + connections.length < total) {
        fullPageSomewhere = true;
        owesAfterThisRound.add(serverId);
      }
    }
    // THE LOST-PAGE CHECK (same defect, same fix, as `livenessSweep`): a server that reported more
    // data and then failed to deliver a page has gone silent mid-pagination, not ended. Reading
    // that as an ending makes a scan that MISSED live connections report itself complete — and here
    // that is `verifiedGone:true` for a principal still holding a connection past the first page.
    for (const s of owed) if (!deliveredThisRound.has(s)) lostPage = true;
    owed = owesAfterThisRound;
    if (!fullPageSomewhere) break; // no server still has a full page → done
    if (page === MAX_PAGES - 1) truncated = true;
  }
  return { conns, complete: gotAnyReply && !truncated && !malformed && !lostPage };
}

/** One CONNZ round: fan out the account request, collect every server's reply within the window. */
function connzRound(
  observerConn: NatsConnection,
  accountId: string,
  offset: number,
  opts: Required<Pick<EvictOptions, "settleMs" | "maxWaitMs" | "pageLimit">>,
  sweep: string,
  seq: number,
  replyPrefix = MEMBERSHIP_INBOX_PREFIX,
  invalidReply?: () => void,
): Promise<ConnzReply[]> {
  return new Promise((resolve) => {
    // The reply inbox must sit under the observer credential's allowed subscription prefix.
    // Legacy callers use the membership prefix; the census reader supplies its account prefix.
    // `sweep` is a per-call collision-resistant nonce: concurrent sweeps (a plane reclaim next to an
    // eviction verify) subscribe to DISJOINT inboxes, so one sweep's page reply can never satisfy —
    // or falsely complete — another's round.
    const inbox = `${replyPrefix}.evict.${sweep}.${seq}`;
    const out: ConnzReply[] = [];
    let settle: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (settle) clearTimeout(settle);
      clearTimeout(hard);
      try { sub.unsubscribe(); } catch { /* draining */ }
      resolve(out);
    };
    const sub = observerConn.subscribe(inbox, {
      callback: (err, msg) => {
        if (err) { invalidReply?.(); return; }
        try { out.push(msg.json<ConnzReply>()); } catch { invalidReply?.(); }
        if (settle) clearTimeout(settle);
        settle = setTimeout(finish, opts.settleMs);
      },
    });
    const hard = setTimeout(finish, opts.maxWaitMs);
    observerConn.publish(
      connzRequestSubject(accountId),
      enc(JSON.stringify({ subscriptions: false, auth: true, offset, limit: opts.pageLimit })),
      { reply: inbox },
    );
  });
}

/** One live connection named the way KICK names it: the server that holds it and its connection id
 *  there. What a sweep hands a kicker, and what a kick authority checks against an account's census. */
export interface KickTarget {
  serverId: string;
  cid: number;
}

/** KICK one connection by cid on the server that reported it. No per-cid ack from the broker; the
 *  caller's re-scan is the verification. A publish/permission failure is surfaced (thrown up), so a
 *  mis-scoped evictor cred fails loud rather than silently not-kicking. */
export async function kickConnection(evictorConn: NatsConnection, conn: KickTarget): Promise<void> {
  // Request/reply so a broker-side error (bad permissions, unknown server) surfaces rather than a
  // fire-and-forget publish that a mis-scoped cred would swallow. The ServerAPIResponse `data` is
  // empty on success; we don't parse it (re-scan verifies) but DO honor an `error` field.
  const res = await evictorConn.request(serverKickSubject(conn.serverId), enc(JSON.stringify({ cid: conn.cid })), { timeout: 2000 });
  const body = res.json<{ error?: { description?: string } }>();
  if (body?.error) throw new Error(`KICK cid ${conn.cid} on ${conn.serverId} refused: ${body.error.description ?? "unknown"}`);
}

/** What one COMPLETE account-scoped CONNZ page says about a connection: it is in the account, it is
 *  not, or the page did not answer whole. KICK takes a connection id and checks no account, so a
 *  process that holds the broker-wide kick credential on behalf of several spaces decides here, on
 *  a scan it completed itself, before the request leaves. `absent` and `unreadable` both refuse: a
 *  page that did not answer is not proof the connection is gone, and a connection this account cannot
 *  see is not this account's to drop. */
export async function accountHoldsConnection(
  observerConn: NatsConnection,
  accountId: string,
  target: KickTarget,
  options: EvictOptions = {},
): Promise<"present" | "absent" | "unreadable"> {
  const page = await scanLive(observerConn, accountId, {
    settleMs: options.settleMs ?? 250,
    maxWaitMs: options.maxWaitMs ?? 2000,
    pageLimit: options.pageLimit ?? 1024,
  });
  if (!page.complete) return "unreadable";
  return page.conns.some((c) => c.serverId === target.serverId && c.cid === target.cid) ? "present" : "absent";
}

/** What a sweep kicks with: the kick-only evictor connection, a supplier that opens it once a live
 *  match exists, or a kick function another process answers for, such as the one kick authority of a
 *  multi-space delivery host. With a function, this process opens no kick credential. */
export type Kicker = NatsConnection | (() => Promise<NatsConnection>) | { readonly kick: (target: KickTarget) => Promise<void> };

/**
 * Evict every live connection of one principal — the kill-live half of revocation, to be called
 * ONLY AFTER the deny-new is committed (ledger revoke / cred expiry / ACL removal). Scans, KICKs
 * each matching cid on its own server, then re-scans up to `maxVerifyRounds` to confirm the
 * principal is gone. Fail-closed: a partial scan is `verifiedGone:false, scanComplete:false`, and a
 * principal that was never live is an idempotent success no-op.
 *
 * The name carries the precondition: this is `evictDeniedPrincipal`-shaped — it does NOT deny new
 * connects; without a committed deny-new a kicked client reconnects with a fresh cid.
 */
export async function evictDeniedPrincipal(
  observerConn: NatsConnection,
  evictorConn: Kicker,
  accountId: string,
  principal: string,
  options: EvictOptions = {},
): Promise<EvictionResult> {
  return (await evictDeniedPrincipals(observerConn, evictorConn, accountId, [principal], options))[0]!;
}

/** The most principals one {@link evictDeniedPrincipals} sweep (and one `evictPrincipals`
 *  delivery-admin request) carries. A caller with a larger set sends it in chunks. */
export const EVICT_PRINCIPALS_MAX = 256;

/** How many KICK requests one {@link evictDeniedPrincipals} sweep has in flight at a time. */
export const KICK_CONCURRENCY = 16;

/**
 * {@link evictDeniedPrincipal} for a SET of denied principals in ONE shared sweep: one CONNZ scan
 * for the whole set, a KICK for every matching cid ({@link KICK_CONCURRENCY} in flight at a time,
 * all settled before the next scan), and one re-scan per verify round that checks
 * every principal still pending. The broker work is a constant number of scans for the set rather
 * than one scan → KICK → verify cycle per principal. Each principal gets its own result, in input
 * order, with the same fail-closed reading: an under-reported scan leaves every principal it would
 * have decided `verifiedGone:false, scanComplete:false`.
 */
export async function evictDeniedPrincipals(
  observerConn: NatsConnection,
  evictorConn: Kicker,
  accountId: string,
  principals: readonly string[],
  options: EvictOptions = {},
): Promise<EvictionResult[]> {
  const { keepConnections } = options;
  if (keepConnections && (principals.length !== 1 || options.userKeys?.length !== 1 || options.connections !== undefined || keepConnections.length === 0 ||
      keepConnections.some((t) => !/^N[A-Z2-7]{55}$/.test(t.serverId) || !Number.isSafeInteger(t.cid) || t.cid < 1)))
    throw new Error("evictDeniedPrincipals: a holder exclusion requires one principal, one user key and valid connection bindings");
  const same = (a: KickTarget, b: KickTarget) => a.serverId === b.serverId && a.cid === b.cid;
  if (options.connections !== undefined && (options.connections.length === 0 || options.connections.length > 256 ||
    options.connections.some((t) => !t || !/^N[A-Z2-7]{55}$/.test(t.serverId) || !Number.isSafeInteger(t.cid) || t.cid <= 0)))
    throw new Error("evictDeniedPrincipals: exact connections must be non-empty serverId and positive cid pairs");
  if (options.userKeys !== undefined && (options.userKeys.length === 0 || options.userKeys.length > 256 || options.userKeys.some((k) => !isUserNkey(k))))
    throw new Error("evictDeniedPrincipals: userKeys must be a non-empty list of user public keys");
  const opts = {
    maxVerifyRounds: options.maxVerifyRounds ?? 3,
    settleMs: options.settleMs ?? 250,
    maxWaitMs: options.maxWaitMs ?? 2000,
    pageLimit: options.pageLimit ?? 1024,
  };
  const set = [...new Set(principals)];
  if (set.length > EVICT_PRINCIPALS_MAX)
    throw new Error(`evictDeniedPrincipals: ${set.length} principals exceed the ${EVICT_PRINCIPALS_MAX}-principal sweep bound; send them in chunks`);
  const out = new Map<string, EvictionResult>();
  const answer = () => principals.map((p) => out.get(p)!);
  const byPrincipal = (conns: LiveConn[], among: Iterable<string>) => {
    const m = new Map<string, LiveConn[]>([...among].map((p) => [p, []]));
    for (const c of conns) {
      if (keepConnections?.some((t) => same(t, c))) continue;
      if (options.connections !== undefined && !options.connections.some((t) => t.serverId === c.serverId && t.cid === c.cid)) continue;
      if (options.userKeys !== undefined && (c.userNkey === undefined || !options.userKeys.includes(c.userNkey))) continue;
      m.get(c.principal)?.push(c);
    }
    return m;
  };

  const first = await scanLive(observerConn, accountId, opts);
  if (!first.complete) {
    for (const p of set)
      out.set(p, { principal: p, kicked: 0, remaining: 0, verifiedGone: false, scanComplete: false, note: "CONNZ scan under-reported (no responder, truncation, API error, or malformed reply) - eviction UNKNOWN, not attempted" });
    return answer();
  }
  if (keepConnections && !keepConnections.every((t) => first.conns.some((c) => same(t, c) && set.includes(c.principal) &&
      (options.userKeys === undefined || c.userNkey !== undefined && options.userKeys.includes(c.userNkey))))) {
    return principals.map(principal => ({ principal, kicked: 0, remaining: 0, verifiedGone: false, scanComplete: true, note: "the holder was not seen in CONNZ" }));
  }

  // A complete scan that matches nothing is verified-gone on its own. The evictor supplier is not
  // called unless some principal has a live connection to kick.
  const pending = new Map<string, { kicked: number; note?: string }>();
  for (const [p, targets] of byPrincipal(first.conns, set)) {
    if (targets.length === 0) out.set(p, { principal: p, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true, note: "principal not currently live - nothing to evict" });
    else pending.set(p, { kicked: 0 });
  }
  if (pending.size === 0) return answer();
  const kickOne: (target: KickTarget) => Promise<void> = "kick" in evictorConn
    ? evictorConn.kick
    : await (async () => {
      const conn = typeof evictorConn === "function" ? await evictorConn() : evictorConn;
      return (target: KickTarget) => kickConnection(conn, target);
    })();
  // KICKs are independent per connection, so they run KICK_CONCURRENCY at a time; every one of them
  // settles before the verify re-scan reads the result.
  const kickAll = async (live: Map<string, LiveConn[]>) => {
    const queue = [...live].flatMap(([p, targets]) => targets.map((t) => ({ st: pending.get(p)!, t })));
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          await kickOne(next.t);
          next.st.kicked++;
        } catch (e) {
          next.st.note = e instanceof Error ? e.message : String(e);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(KICK_CONCURRENCY, queue.length) }, worker));
  };
  await kickAll(byPrincipal(first.conns, pending.keys()));

  // Verify by re-scan — a client kicked before deny-new fully propagates can reconnect with a fresh
  // cid, so loop until every principal is gone or the rounds run out (never one snapshot).
  for (let round = 0; round < opts.maxVerifyRounds && pending.size > 0; round++) {
    const rescan = await scanLive(observerConn, accountId, opts);
    if (!rescan.complete) {
      for (const [p, st] of pending)
        out.set(p, { principal: p, kicked: st.kicked, remaining: 0, verifiedGone: false, scanComplete: false, note: st.note ?? "verify re-scan under-reported - eviction UNKNOWN" });
      return answer();
    }
    const live = byPrincipal(rescan.conns, pending.keys());
    for (const [p, still] of live) {
      if (still.length > 0) continue;
      const st = pending.get(p)!;
      out.set(p, { principal: p, kicked: st.kicked, remaining: 0, verifiedGone: true, scanComplete: true, note: st.note });
      pending.delete(p);
      live.delete(p);
    }
    // Still live — kick the fresh cids and try again (bounded by maxVerifyRounds).
    await kickAll(live);
    if (round === opts.maxVerifyRounds - 1)
      for (const [p, still] of live) {
        const st = pending.get(p)!;
        out.set(p, { principal: p, kicked: st.kicked, remaining: still.length, verifiedGone: false, scanComplete: true, note: st.note ?? `${still.length} connection(s) still live after ${opts.maxVerifyRounds} verify rounds - is deny-new committed?` });
      }
  }
  // maxVerifyRounds of 0 leaves kicked principals undecided: not verified.
  for (const [p, st] of pending)
    if (!out.has(p)) out.set(p, { principal: p, kicked: st.kicked, remaining: 0, verifiedGone: false, scanComplete: true, note: st.note });
  return answer();
}

// ---- Plane-claim CONNZ liveness (#29 HIGH 3): the delivery-admin oracle's read half ----

/** One plane-owned connection's broker identity, captured at connect from the protocol INFO and
 *  pinned in the auth plane's durable claim row. `serverId` is the broker RUN's ephemeral id (a
 *  restart mints a new one), `cid` is that server's connection id, `userNkey` is the connection's
 *  stable user public key (the self-minted authority identity). */
export interface PlaneConnTuple {
  serverId: string;
  cid: number;
  userNkey: string;
}

/** The closed plane-liveness query: exactly the TWO ownership-bearing sealed-scanner tuples out of
 *  the plane claim row — never a generic CONNZ filter (the delivery daemon derives the allowed
 *  connection labels from its own space; a caller cannot probe arbitrary connections). */
export interface PlaneLivenessQuery {
  ledger: PlaneConnTuple;
  records: PlaneConnTuple;
}

/** Per-role verdict. `live` = the claimed identity (or its user nkey anywhere) is connected NOW;
 *  `gone` = a COMPLETE sweep conclusively proves it absent; `unknown` = the observation cannot
 *  decide (incomplete sweep) — a caller MUST treat unknown as "may still be live" (refuse
 *  takeover), never as gone. */
export type PlaneRoleLiveness = "live" | "gone" | "unknown";

/** The oracle's bound reply: each queried tuple echoed with its verdict (a reply that does not
 *  echo the caller's exact query never authorizes), plus `sweepComplete` — CONNZ OBSERVATION
 *  completeness (every round replied, no truncation), NEVER any statement about a sealed scan
 *  having finished (the critic's mid-scan-crash wedge; reclaim gates on liveness alone). */
export interface PlaneLivenessResult {
  ledger: { tuple: PlaneConnTuple; state: PlaneRoleLiveness };
  records: { tuple: PlaneConnTuple; state: PlaneRoleLiveness };
  sweepComplete: boolean;
  note?: string;
}

/** Structural tuple validation (closed parse — the wire crosses a trust boundary in BOTH
 *  directions: the daemon validates the query, the auth plane validates the echo). CLOSED schema:
 *  an unknown field refuses (a v1 tuple is exactly these three keys). */
export function isPlaneConnTuple(v: unknown): v is PlaneConnTuple {
  if (v === null || typeof v !== "object") return false;
  for (const k of Object.keys(v)) if (k !== "serverId" && k !== "cid" && k !== "userNkey") return false;
  const t = v as Partial<PlaneConnTuple>;
  return (
    typeof t.serverId === "string" && t.serverId.length > 0 && t.serverId.length <= 128 &&
    typeof t.cid === "number" && Number.isSafeInteger(t.cid) && t.cid > 0 &&
    isUserNkey(t.userNkey)
  );
}

/** Closed parse of a wire-crossing {@link PlaneLivenessResult} (the auth plane validates the
 *  delivery-admin rail's reply BEFORE reasoning over it): exactly the v1 keys, both role objects
 *  exactly `{ tuple, state }`, states in the enum, tuples closed. Undefined on ANY violation — the
 *  caller maps that to `unknown` (a garbled oracle must block takeover, never authorize it). */
export function parsePlaneLivenessResult(v: unknown): PlaneLivenessResult | undefined {
  if (v === null || typeof v !== "object") return undefined;
  for (const k of Object.keys(v)) if (!["ledger", "records", "sweepComplete", "note"].includes(k)) return undefined;
  const r = v as Partial<PlaneLivenessResult>;
  const role = (x: unknown): { tuple: PlaneConnTuple; state: PlaneRoleLiveness } | undefined => {
    if (x === null || typeof x !== "object") return undefined;
    for (const k of Object.keys(x)) if (k !== "tuple" && k !== "state") return undefined;
    const y = x as { tuple?: unknown; state?: unknown };
    if (!isPlaneConnTuple(y.tuple)) return undefined;
    if (y.state !== "live" && y.state !== "gone" && y.state !== "unknown") return undefined;
    return { tuple: y.tuple, state: y.state };
  };
  const ledger = role(r.ledger);
  const records = role(r.records);
  if (ledger === undefined || records === undefined) return undefined;
  if (typeof r.sweepComplete !== "boolean") return undefined;
  if (r.note !== undefined && (typeof r.note !== "string" || r.note.length === 0 || r.note.length > 2048)) return undefined;
  return { ledger, records, sweepComplete: r.sweepComplete, ...(r.note !== undefined ? { note: r.note } : {}) };
}

/** A CONNZ connection row as this sweep needs it: identity fields only. `tags` is carried because
 *  {@link principalFromConnz} reads the `principal:` tag a STATICALLY-minted user surfaces (a
 *  callout-minted one surfaces the name-form in `authorized_user` and no tags at all). */
interface PlaneConnzConn {
  cid?: number;
  name?: string;
  tags?: string[];
  authorized_user?: string;
}

/** One swept connection, projected for BOTH liveness questions this module answers: the plane
 *  reclaim keys on `(serverId, cid)` and the connection's user nkey, the freeze-holder probe keys
 *  on the attributed `principal`. Captured in ONE pass so the two verdicts can never be drawn from
 *  differently-validated observations. */
export interface SweptConn {
  /** The broker-reported connection name, when present. */
  label?: string;
  serverId: string;
  cid: number;
  userNkey?: string;
  /** {@link principalFromConnz} attribution, absent when the row is unattributable (infra/open/nkey). */
  principal?: string;
}

export interface LivenessSweep {
  /** At least one server answered, even when its page was malformed. */
  gotAnyReply: boolean;
  /** Pagination reached its safety ceiling. False alone does not prove completeness. */
  truncated: boolean;
  conns: SweptConn[];
  /** CONNZ OBSERVATION completeness: every round replied, well-formed, no truncation. */
  sweepComplete: boolean;
  /** The SPEC 13.13 single-server proof — see {@link observePlaneLiveness}'s doc for why absence
   *  alone cannot yield `gone` without it. Never a reply-count guess: every responder must DECLARE
   *  standalone topology, and exactly one must reply. */
  singleServerProven: boolean;
  clusterDeclared: boolean;
  repliers: number;
  /** The one replying server's id, present exactly when {@link singleServerProven} is true. It comes from
   *  the reply envelope, so an account with no live connection still names its server. */
  provenServerId?: string;
  /** The broker names and IDs reported by the successful account census replies. */
  brokerNames: { serverId: string; name: string }[];
  /** That server's own clock in Unix seconds, the earliest its reply envelopes read; present only with
   *  {@link provenServerId} and when every reply carried a readable time. */
  provenServerNow?: number;
}

/** A server envelope's `time`: an RFC 3339 date-time with a zone, as nats-server writes it. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The read-only CONNZ sweep both liveness verdicts are drawn from — ONE fail-closed observation,
 * shared so a probe and the repair it authorizes can never disagree about what "gone" means.
 *
 * FAIL-CLOSED reply validation: only a SUCCESSFUL, well-formed CONNZ page may count toward an
 * authorizing sweep. An API error, a missing/empty server envelope, a present but non-string (or
 * empty-string) cluster declaration, an envelope/data server-id mismatch, or a structurally
 * incomplete data page each mark the sweep malformed (⇒ every verdict `unknown`).
 */
async function livenessSweep(
  observerConn: NatsConnection,
  accountId: string,
  options: EvictOptions = {},
): Promise<LivenessSweep> {
  const opts = {
    settleMs: options.settleMs ?? 250,
    maxWaitMs: options.maxWaitMs ?? 2000,
    pageLimit: options.pageLimit ?? 1024,
  };
  const conns: SweptConn[] = [];
  let gotAnyReply = false;
  let truncated = false;
  let malformed = false;
  let clusterDeclared = false; // any responder DECLARED cluster membership — single-server unproven
  const repliers = new Set<string>();
  const sweep = randomUUID(); // per-sweep reply-inbox nonce: concurrent sweeps must never cross-talk
  let seq = 0;
  // Servers that reported MORE data after the previous round, and therefore OWE a page on this one.
  // A server that owes a page and does not deliver a well-formed one has UNDER-REPORTED — the sweep
  // must not read that silence as the end of the data (see `lostPage`).
  let owed = new Set<string>();
  let lostPage = false;
  let serverNow: number | null | undefined;
  const brokerNames = new Map<string, string>();
  let namesComplete = true;
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * opts.pageLimit;
    const replies = await connzRound(observerConn, accountId, offset, opts, sweep, seq++);
    if (replies.length) gotAnyReply = true;
    let fullPageSomewhere = false;
    const deliveredThisRound = new Set<string>();
    const owesAfterThisRound = new Set<string>();
    for (const r of replies) {
      if (!hasConnzPage(r)) {
        malformed = true;
        continue;
      }
      const envId = r.server?.id;
      const cluster = (r.server as { cluster?: unknown } | undefined)?.cluster;
      if (
        typeof envId !== "string" || envId.length === 0 ||
        (cluster !== undefined && (typeof cluster !== "string" || cluster.length === 0)) ||
        (r.data.server_id !== undefined && r.data.server_id !== envId) ||
        (r.data.offset !== undefined && (typeof r.data.offset !== "number" || !Number.isSafeInteger(r.data.offset) || r.data.offset < 0))
      ) {
        malformed = true;
        continue;
      }
      const serverId = envId;
      repliers.add(serverId);
      const name = r.server?.name;
      const lastName = brokerNames.get(serverId);
      if (typeof name !== "string" || !name || (lastName !== undefined && lastName !== name)) namesComplete = false;
      else brokerNames.set(serverId, name);
      const rawTime = (r.server as { time?: unknown } | undefined)?.time;
      const time = typeof rawTime === "string" && ISO_DATE_TIME.test(rawTime) ? Date.parse(rawTime) : Number.NaN;
      serverNow = Number.isFinite(time) && time > 0 && serverNow !== null ? Math.min(serverNow ?? Infinity, Math.floor(time / 1000)) : null;
      if (typeof cluster === "string") clusterDeclared = true;
      const cs = r.data.connections as PlaneConnzConn[];
      for (const c of cs) {
        if (typeof c.cid !== "number") {
          malformed = true; // an id-less row could BE the claimed connection — fail safe
          continue;
        }
        const principal = principalFromConnz(c, { allowPlatform: true });
        conns.push({
          serverId, cid: c.cid,
          ...(typeof c.name === "string" ? { label: c.name } : {}),
          ...(typeof c.authorized_user === "string" ? { userNkey: c.authorized_user } : {}),
          ...(principal === null ? {} : { principal }),
        });
      }
      const total = r.data.total;
      // PROGRESS, not merely a reply: a server that owes the rest of its data discharges that debt
      // only by handing some over (`cs.length > 0`) or by showing there is none left to hand
      // (`offset >= total`). An empty page at an offset still short of `total` answers without
      // delivering, and accepting it as an ending clears the debt exactly as silence used to.
      if (cs.length > 0 || offset >= total) deliveredThisRound.add(serverId);
      if (cs.length >= opts.pageLimit && offset + cs.length < total) {
        fullPageSomewhere = true;
        owesAfterThisRound.add(serverId);
      }
    }
    // THE LOST-PAGE CHECK. A server that said "there is more" and then failed to deliver the rest
    // has not ended its data — it has stopped mid-pagination, and its remaining connections were
    // never seen. Reading that as the end is how a sweep that MISSED a live connection reports
    // itself COMPLETE, and a complete-and-absent sweep is exactly what authorizes `gone`. Fail
    // closed: the observation is an under-report, not an ending.
    for (const s of owed) if (!deliveredThisRound.has(s)) lostPage = true;
    owed = owesAfterThisRound;
    if (!fullPageSomewhere) break;
    if (page === MAX_PAGES - 1) truncated = true;
  }
  const sweepComplete = gotAnyReply && !truncated && !malformed && !lostPage;
  const singleServerProven = sweepComplete && !clusterDeclared && repliers.size === 1;
  return {
    conns, gotAnyReply, truncated, sweepComplete, clusterDeclared, repliers: repliers.size, singleServerProven,
    ...(singleServerProven ? { provenServerId: [...repliers][0]! } : {}),
    brokerNames: namesComplete ? [...brokerNames].map(([serverId, name]) => ({ serverId, name })) : [],
    ...(singleServerProven && typeof serverNow === "number" ? { provenServerNow: serverNow } : {}),
  };
}

/** The one-line reason a sweep cannot yield `gone`, or undefined when it can. `decision` names what
 *  the verdict was going to authorize, so the operator reads why THIS answer is withheld. */
function sweepShortfallNote(s: LivenessSweep, decision: string): string | undefined {
  if (!s.sweepComplete)
    return "CONNZ sweep under-reported (no responder, truncation, an API error, or a malformed reply) - liveness UNKNOWN";
  if (s.singleServerProven) return undefined;
  return s.clusterDeclared
    ? `the broker DECLARES cluster membership - a partitioned member could still hold the connection, so CONNZ liveness cannot adjudicate ${decision} outside the single-server mode (SPEC 13.13) - liveness UNKNOWN`
    : `${s.repliers} distinct servers replied - the single-server mode the verdict requires is unproven (SPEC 13.13) - liveness UNKNOWN`;
}

/**
 * Answer a plane-liveness query over the account's live connections (the delivery daemon's
 * read-only half of the #29 HIGH 3 reclaim protocol; observer cred only, no KICK). Verdict rules,
 * fail-safe by construction:
 *
 *  - `live`: a connection carrying the claimed `userNkey` exists ANYWHERE (any server, any cid —
 *    wider than the exact tuple on purpose: an identity that still holds ANY connection must block
 *    takeover), or the exact `(serverId, cid)` pair is present.
 *  - `gone`: the sweep is COMPLETE, the observation PROVES the single-server mode, and the claimed
 *    `userNkey` appears nowhere. This includes the claimed `serverId` being absent from the
 *    repliers entirely: `server_id` is per-broker-RUN, so after a broker restart the claimed
 *    incarnation can never reply again while every connection it held is gone by definition —
 *    requiring its reply forever would turn every whole-stack crash into a permanent reclaim
 *    wedge (the inverted-lockout class).
 *
 *    THE SINGLE-SERVER PROOF (SPEC 13.13): CONNZ absence alone cannot distinguish a RESTARTED
 *    claimed server (genuinely gone) from a PARTITIONED one (live, unreachable) — both present as
 *    "the claimed serverId did not reply". The discriminator is the responding server's OWN
 *    topology declaration, never an inference from who replied: `gone` additionally requires that
 *    EVERY reply carried a server envelope declaring NO cluster membership (`server.cluster`
 *    absent — nats-server sets it, config-named or dynamically generated, whenever clustering is
 *    configured) and that exactly ONE distinct server replied. A standalone process cannot have a
 *    silent same-cluster peer holding the claimed connection, so its complete reply is the whole
 *    truth; a partitioned cluster member still DECLARES its cluster and reads `unknown`. NAMED
 *    RESIDUALS: a leafnode/gateway-extended account is outside the cluster self-report (such
 *    topologies are out of contract for the auth account until a multi-server incarnation
 *    authority exists), and a backup-restore onto a fresh broker can present a still-running
 *    foreign predecessor's `serverId` as dead.
 *  - `unknown`: the sweep under-reported (no replies, truncation, an unroutable row) OR the
 *    single-server mode is unproven (a cluster self-report, multiple repliers, or a reply without
 *    the server envelope) — the caller refuses takeover.
 *
 *  Closed surface: the CONNZ request carries no caller-selected filter (account-wide sweep only)
 *  and the reply exposes ONLY the two bound verdicts + sweep completeness — never a connection
 *  listing. A row matching the claimed nkey under ANY connection name counts live (fail safe);
 *  the residual "is this nkey connected" bit the verb leaks is strictly weaker than the kick
 *  authority the same rail already carries.
 */
export async function observePlaneLiveness(
  observerConn: NatsConnection,
  accountId: string,
  query: PlaneLivenessQuery,
  options: EvictOptions = {},
): Promise<PlaneLivenessResult> {
  const s = await livenessSweep(observerConn, accountId, options);
  const verdict = (tuple: PlaneConnTuple): PlaneRoleLiveness => {
    const live = s.conns.some((c) => c.userNkey === tuple.userNkey || (c.serverId === tuple.serverId && c.cid === tuple.cid));
    if (live) return "live";
    return s.singleServerProven ? "gone" : "unknown";
  };
  const note = sweepShortfallNote(s, "a plane reclaim");
  return {
    ledger: { tuple: query.ledger, state: verdict(query.ledger) },
    records: { tuple: query.records, state: verdict(query.records) },
    sweepComplete: s.sweepComplete,
    ...(note === undefined ? {} : { note }),
  };
}

/** Observe one account's connections through the same read-only observer credential as the
 * tuple query. The broker enforces the credential's account scope. No wildcard account request,
 * evictor, or credential mint occurs here. Empty results prove absence only when sweepComplete
 * and singleServerProven are both true (SPEC 13.13). */
export async function observeAccountLivenessWithCreds(opts: {
  servers: string;
  observerCreds: string;
  accountId: string;
  options?: EvictOptions;
  /** Require TLS on the observer dial, as every other dial to this broker does. */
  tls?: boolean;
}): Promise<LivenessSweep> {
  if (!isAccountNkey(opts.accountId))
    throw new Error("account liveness requires one account public key");
  const observer = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ tls: opts.tls === true }),
    authenticator: credsAuthenticator(enc(opts.observerCreds)),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
    maxReconnectAttempts: 0,
  });
  try {
    return await livenessSweep(observer, opts.accountId, opts.options ?? {});
  } finally {
    await drainAndClose(observer);
  }
}

/** Resolve the one account connection on the named broker. A deployment must verify its expected
 *  server inventory: a reachable partition might not report an identically named server. */
export function resolvePublisherServer(
  sweep: LivenessSweep, expectedServerIds: ReadonlySet<string>, publisher: { serverName: string; cid: number; principal: string },
): string | undefined {
  if (!sweep.sweepComplete || expectedServerIds.size === 0 || sweep.brokerNames.length !== expectedServerIds.size ||
      !sweep.brokerNames.every(({ serverId }) => expectedServerIds.has(serverId))) return undefined;
  const matches = sweep.brokerNames.filter(({ name }) => name === publisher.serverName);
  if (matches.length !== 1) return undefined;
  const { serverId } = matches[0]!;
  const rows = sweep.conns.filter((row) => row.serverId === serverId && row.cid === publisher.cid);
  return rows.length === 1 && rows[0]!.principal === publisher.principal ? serverId : undefined;
}


export type AccountCensusResult = {
  accountId: string; expectedServerId: string; observedAt: number;
} & (
  | { state: "complete"; connections: SweptConn[] }
  | { state: "unknown"; reason: "no-reply" | "invalid-reply" | "unsupported-topology" | "incomplete-page" }
);

/** One complete account page from a pinned standalone server, using census-only credentials.
 * No pagination, event subscriptions or KICK. The host must independently establish that its
 * deployment has no leaf/gateway or foreign-restore predecessor. This observation is neither
 * that deployment proof nor a terminal retirement verdict; cutoff/readiness checks stay outside.
 */
export async function observeAccountCensusWithCreds(opts: {
  servers: string; observerCreds: string; accountId: string; expectedServerId: string;
  options?: { settleMs?: number; maxWaitMs?: number; pageLimit?: number };
}): Promise<AccountCensusResult> {
  const { servers, observerCreds, accountId, expectedServerId } = opts;
  const prefix = accountCensusInboxPrefix(accountId);
  if (!/^N[A-Z2-7]{55}$/.test(expectedServerId)) throw new Error("account census requires a pinned server public key");
  fromPublic(expectedServerId);
  const bounds = { settleMs: opts.options?.settleMs ?? 250, maxWaitMs: opts.options?.maxWaitMs ?? 2000, pageLimit: opts.options?.pageLimit ?? 1024 };
  if (!Object.values(bounds).every((v) => Number.isSafeInteger(v) && v > 0) || bounds.settleMs > bounds.maxWaitMs
    || bounds.maxWaitMs > 2000 || bounds.pageLimit > 1024) throw new Error("account census bounds are unsupported");
  // This is a local scope preflight, not signature verification. The broker authenticates the
  // credential on connect. A legacy/shared-inbox or broader credential is not a substitute.
  const claims = credsClaims(observerCreds), nats = claims.nats;
  const exactly = (raw: unknown, expected: string) => Array.isArray(raw) && raw.length === 1 && raw[0] === expected;
  if (!nats || typeof nats !== "object" || !exactly(nats.pub?.allow, connzRequestSubject(accountId))
    || !exactly(nats.sub?.allow, `${prefix}.>`) || Object.hasOwn(nats, "resp")
    || typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000))
    throw new Error("account census requires its account-scoped request and reply credential");
  const observer = await dialerFor(servers)({ servers, authenticator: credsAuthenticator(enc(observerCreds)),
    inboxPrefix: prefix, reconnect: false, timeout: bounds.maxWaitMs });
  try {
    let invalid = false;
    const replies = await connzRound(observer, accountId, 0, bounds, randomUUID(), 0, prefix, () => { invalid = true; });
    const base = { accountId, expectedServerId, observedAt: Date.now() };
    const unknown = (reason: Extract<AccountCensusResult, { state: "unknown" }>["reason"]): AccountCensusResult => ({ ...base, state: "unknown", reason });
    if (invalid) return unknown("invalid-reply");
    if (replies.length === 0) return unknown("no-reply");
    if (replies.length !== 1) return unknown("unsupported-topology");
    const reply = replies[0];
    if (!reply || typeof reply !== "object" || Array.isArray(reply) || reply.error !== undefined || !reply.server || !reply.data)
      return unknown("invalid-reply");
    if (reply.server.id !== expectedServerId || reply.server.cluster !== undefined) return unknown("unsupported-topology");
    const data = reply.data;
    if (data.server_id !== expectedServerId || data.offset !== 0 || !Array.isArray(data.connections)
      || !Number.isSafeInteger(data.total) || data.total! < 0 || !Number.isSafeInteger(data.num_connections)) return unknown("invalid-reply");
    if (data.total !== data.connections.length || data.num_connections !== data.connections.length || data.connections.length > bounds.pageLimit)
      return unknown("incomplete-page");
    const ids = new Set<number>(), connections: SweptConn[] = [];
    for (const row of data.connections) {
      if (!row || typeof row !== "object" || !Number.isSafeInteger(row.cid) || row.cid! <= 0 || ids.has(row.cid!)) return unknown("invalid-reply");
      if ((row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.some((tag) => typeof tag !== "string")))
        || (row.authorized_user !== undefined && typeof row.authorized_user !== "string")) return unknown("invalid-reply");
      ids.add(row.cid!);
      const principal = principalFromConnz(row, { allowPlatform: true });
      connections.push({ serverId: expectedServerId, cid: row.cid!, ...(principal === null ? {} : { principal }),
        ...(isUserNkey(row.authorized_user) ? { userNkey: row.authorized_user } : {}) });
    }
    return { ...base, state: "complete", connections };
  } finally {
    await drainAndClose(observer);
  }
}

/** Creds-level wrapper for the delivery daemon's admin-rail plane-liveness verb: open the $SYS
 *  observer PER CALL (the eviction seam's rule — never a standing $SYS connection), run
 *  {@link observePlaneLiveness}, drain. Read-only: no evictor cred enters this path. */
export async function observePlaneLivenessWithCreds(opts: {
  servers: string;
  tls: boolean;
  observerCreds: string;
  accountId: string;
  query: PlaneLivenessQuery;
  options?: EvictOptions;
}): Promise<PlaneLivenessResult> {
  const observer = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ tls: opts.tls }),
    authenticator: credsAuthenticator(enc(opts.observerCreds)),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
    maxReconnectAttempts: 0,
  });
  try {
    return await observePlaneLiveness(observer, opts.accountId, opts.query, opts.options ?? {});
  } finally {
    await drainAndClose(observer).catch(() => {});
  }
}

// ---- Freeze-holder liveness: the READ half of principal eviction (Cotal #391) ----
//
// Until this existed, the ONLY principal-scoped liveness in the product was FUSED WITH THE KICK
// inside `evictDeniedPrincipal` — `verifiedGone` is a product of scan→KICK→re-scan. A repair path
// that must REFUSE while a holder is still alive therefore had no way to ask the question without
// first killing the answer: using eviction as its own precheck kills a live holder before anything
// can refuse on its behalf. That inverts the guard, so the read half is a separate primitive.
//
// Read-only by construction: this takes ONLY the observer connection. The kick-capable evictor
// credential is not a parameter, so no future edit can quietly make the probe destructive.

/** A principal's liveness verdict. `live` = a connection attributed to it exists NOW; `gone` = a
 *  COMPLETE, single-server-proven sweep proves none does; `unknown` = the observation cannot decide.
 *  A caller MUST treat `unknown` as "may still be live" — never as gone. */
export type PrincipalLiveness = "live" | "gone" | "unknown";

/** The probe's bound reply: the principal ECHOED back with its verdict (a reply that does not echo
 *  the exact principal asked about never authorizes), plus `sweepComplete` — CONNZ observation
 *  completeness, kept as its own field and NEVER folded into the verdict. */
export interface PrincipalLivenessResult {
  principal: string;
  state: PrincipalLiveness;
  sweepComplete: boolean;
  note?: string;
}

/** Closed, ECHO-BOUND parse of a wire-crossing {@link PrincipalLivenessResult} — the caller
 *  validates the delivery-admin rail's reply BEFORE reasoning over it. Exactly the v1 keys, the
 *  state in the enum, and the echoed principal EQUAL to the one queried. Undefined on ANY
 *  violation; the caller maps that to `unknown` (a garbled or foreign oracle must block the repair,
 *  never authorize it). `expected` is required precisely so the echo cannot be forgotten. */
export function parsePrincipalLivenessResult(v: unknown, expected: string): PrincipalLivenessResult | undefined {
  if (v === null || typeof v !== "object") return undefined;
  for (const k of Object.keys(v)) if (!["principal", "state", "sweepComplete", "note"].includes(k)) return undefined;
  const r = v as Partial<PrincipalLivenessResult>;
  if (typeof r.principal !== "string" || r.principal !== expected) return undefined;
  if (r.state !== "live" && r.state !== "gone" && r.state !== "unknown") return undefined;
  if (typeof r.sweepComplete !== "boolean") return undefined;
  if (r.note !== undefined && (typeof r.note !== "string" || r.note.length === 0 || r.note.length > 2048)) return undefined;
  return { principal: r.principal, state: r.state, sweepComplete: r.sweepComplete, ...(r.note !== undefined ? { note: r.note } : {}) };
}

/**
 * Answer whether ONE principal holds any live connection — the read-only half of principal
 * eviction, drawn from the SAME {@link livenessSweep} the plane oracle uses, so an observation good
 * enough to authorize a repair is validated identically wherever it is read.
 *
 *  - `live`: a complete sweep attributed at least one connection to the principal.
 *  - `gone`: the sweep is COMPLETE, the single-server mode is PROVEN (SPEC 13.13), and no connection
 *    attributes to the principal. The single-server proof is required for the same reason the plane
 *    reclaim requires it: in a clustered account, CONNZ absence cannot distinguish a genuinely dead
 *    holder from a live one behind a partition, and reading the second as "gone" is exactly the
 *    unsafe direction for a repair that revokes and evicts a credential family.
 *  - `unknown`: the sweep under-reported, or the single-server mode is unproven.
 *
 * Refuses a non-principal loudly: CONNZ attribution only ever surfaces `local`/`u_…` owners, so a
 * syntactically-valid non-principal would sweep clean and return a HEALTHY `gone` — false
 * confidence for a typo'd target. Same boundary `executeEviction` applies to its filter.
 */
export async function observePrincipalLiveness(
  observerConn: NatsConnection,
  accountId: string,
  principal: string,
  options: EvictOptions = {},
): Promise<PrincipalLivenessResult> {
  const parsed = parsePrincipalKey(principal);
  if (!parsed || !isPrincipalOwnerToken(parsed.owner, { allowLocal: true, allowPlatform: true }))
    throw new Error(`principalLiveness: "${principal}" is not a real owner.actor principal (owner must be \`local\`, a derived \`u_…\` or a platform \`p_…\` token — the shapes CONNZ attribution can surface); a clean sweep for it would be false confidence, not a verdict`);
  const s = await livenessSweep(observerConn, accountId, options);
  const live = s.conns.some((c) => c.principal === principal);
  const note = sweepShortfallNote(s, "a freeze-holder repair");
  return {
    principal,
    state: live ? "live" : s.singleServerProven ? "gone" : "unknown",
    sweepComplete: s.sweepComplete,
    // A `live` verdict is conclusive on its own — the shortfall note explains a WITHHELD `gone`.
    ...(!live && note !== undefined ? { note } : {}),
  };
}

/** Creds-level wrapper for the delivery daemon's admin-rail principal-liveness verb: open the $SYS
 *  observer PER CALL (the eviction seam's rule — never a standing $SYS connection), run
 *  {@link observePrincipalLiveness}, drain. Read-only: no evictor cred enters this path. */
export async function observePrincipalLivenessWithCreds(opts: {
  servers: string;
  tls: boolean;
  observerCreds: string;
  accountId: string;
  principal: string;
  options?: EvictOptions;
}): Promise<PrincipalLivenessResult> {
  const observer = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ tls: opts.tls }),
    authenticator: credsAuthenticator(enc(opts.observerCreds)),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
    maxReconnectAttempts: 0,
  });
  try {
    return await observePrincipalLiveness(observer, opts.accountId, opts.principal, opts.options ?? {});
  } finally {
    await drainAndClose(observer).catch(() => {});
  }
}

/** Creds-level wrapper for composition roots that hold the two $SYS creds as FILES/strings (the
 *  delivery daemon's admin-rail executor): open the observer (under its granted inbox prefix) PER
 *  CALL. The kick-only evictor is opened only when {@link evictDeniedPrincipal} finds a live match.
 *  A complete scan that matches nothing answers verified-gone without the evictor credential
 *  entering memory or a connection. A live match with no evictor credential throws. Eviction stays
 *  a rare repair/flip step, never a standing $SYS connection. Core owns the connection lifecycle
 *  (the same placement rule as the membership feed), so edge packages never import the transport. */
export async function evictDeniedPrincipalWithCreds(opts: {
  servers: string;
  tls: boolean;
  observerCreds: string;
  evictorCreds?: string;
  /** Loaded only after a complete scan finds a live match. Wins over `evictorCreds` when both are set. */
  openEvictor?: () => Promise<string>;
  accountId: string;
  principal: string;
  options?: EvictOptions;
}): Promise<EvictionResult> {
  const { principal, ...rest } = opts;
  return (await evictDeniedPrincipalsWithCreds({ ...rest, principals: [principal] }))[0]!;
}

/** {@link evictDeniedPrincipals} over per-call observer and evictor connections: one observer
 *  connection and at most one evictor connection for the whole set. */
export async function evictDeniedPrincipalsWithCreds(opts: {
  servers: string;
  tls: boolean;
  observerCreds: string;
  evictorCreds?: string;
  /** Loaded only after a complete scan finds a live match. Wins over `evictorCreds` when both are set. */
  openEvictor?: () => Promise<string>;
  /** Kicks one scanned connection on this sweep's behalf, in place of a kick credential this process
   *  would open: the one kick authority of a multi-space host. When set, no evictor credential is
   *  read or dialled here and `openEvictor` is never called. */
  kick?: (target: KickTarget) => Promise<void>;
  accountId: string;
  principals: readonly string[];
  options?: EvictOptions;
}): Promise<EvictionResult[]> {
  const enc = (s: string) => new TextEncoder().encode(s);
  const transport = standaloneConnectOpts({ tls: opts.tls });
  const observer = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...transport,
    authenticator: credsAuthenticator(enc(opts.observerCreds)),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
    maxReconnectAttempts: 0,
  });
  let evictor: NatsConnection | undefined;
  try {
    return await evictDeniedPrincipals(observer, opts.kick !== undefined ? { kick: opts.kick } : async () => {
      const creds = opts.openEvictor ? await opts.openEvictor() : opts.evictorCreds;
      if (creds === undefined)
        throw new Error("evictDeniedPrincipal: a live match requires the kick-only evictor credential");
      evictor = await dialerFor(opts.servers)({
        servers: opts.servers,
        ...transport,
        authenticator: credsAuthenticator(enc(creds)),
        maxReconnectAttempts: 0,
      });
      return evictor;
    }, opts.accountId, opts.principals, opts.options ?? {});
  } finally {
    if (evictor) await drainAndClose(evictor).catch(() => {});
    await drainAndClose(observer).catch(() => {});
  }
}
