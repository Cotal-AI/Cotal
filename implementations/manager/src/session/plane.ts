import { drainAndClose } from "@cotal-ai/core";
/**
 * The manager's SESSION PLANE: offer mint + redeem ENFORCEMENT + PTY-bridge
 * standup. Each live session serves on its OWN short-lived connection under its OWN per-session
 * credential (SPEC 13.6); the standing connection this plane's ledger rides carries no session rail. The manager holds a single {@link ManagerSessionPlane} field; this module
 * keeps manager.ts surgical — the wiring is a boot line, an attach-handler call, and a stop line.
 *
 * STATIC design: the mint and the redeem COLLAPSE into
 * {@link ManagerSessionPlane.establishAttach}, with the presenter fixed to the AUTHENTICATED attach
 * caller (`ctx.subject.caller`). This is deliberate and buys three things: (1) no un-redeemed-offer
 * window (the offer is born redeemed — a leaked grant releases nothing, and there is no dangling
 * bearer-ish artifact); (2) no new ep command and no `manager-service-contract` churn;
 * (3) redeem enforcement is still core's `redeemSession` — the one-use
 * `issuing` create-CAS plus presenter-equality on the signed grant, unchanged. The WIRE
 * offer/redeem SEPARATION (a second CLI presentation that mints the caller's per-session
 * credential) is the USER-MODE shape; that path refuses loud here.
 *
 * The manager cannot import implementations/auth (implementations never import each other), so the
 * durable ledger is a manager-local {@link kvManagerSessionLedger} over the SAME core row/key
 * types. The full §13.1 lifecycle-gate fence (revision-pinned credential-row staging) belongs to
 * the auth registry and is user-mode's; the static collapsed path fences on the one thing the
 * manager authoritatively knows — its own serving epoch (a successor incarnation's differing epoch
 * loses the finalize re-check) — plus the SERVING credential's own §13.1 gate-checked stage, which
 * is real: the per-session serving credential is minted, staged revision-pinned, released only on
 * the finalize CAS, and revoked by name at the terminal.
 */
import { Kvm } from "@nats-io/kv";
import type { KV } from "@nats-io/kv";
import { RequestError, type NatsConnection } from "@nats-io/transport-node";
import {
  assertSessionStateTransition,
  encodeSessionFrame,
  EpEnvelopeError,
  isCasLoss,
  principalKey,
  sessionLedgerKeyAt,
  writeRefusal,
  type AnchorResolver,
  type AttachSession,
  type SessionCredential,
  type SessionGrant,
  type SessionLedger,
  type SessionLedgerRow,
  type SessionTerminalState,
} from "@cotal-ai/core";
import { mintAttachOffer, staticRedemptionSeam, ManagerSessionRegistry, type SessionServing, type SessionTarget } from "./establish.js";
import { serveSessionBridge, type SessionBridge } from "./bridge.js";
import type { AttachEndReason } from "./bridge.js";
import { serveDirectTerminal, type DirectTerminal } from "./direct.js";
import type { Duplex } from "node:stream";

const TERMINAL = new Set(["closed", "expired", "superseded", "retired"]);

/** A manager-local {@link SessionLedger} over the serving instance's OWN session rows in the
 *  DEDICATED sessions bucket KV (never the auth bucket — §13.9 subject-blindness confinement).
 *  Drives the SAME core row/key types as implementations/auth's ledger with the manager's own KV
 *  CAS: the one-use is `createIssuing`'s create-only CAS; finalize/terminal/revoke are
 *  revision-pinned updates (a lost CAS returns false, and the auth service's §13.6 sweep retries it,
 *  never a silent overwrite).
 *
 *  The key is `session.<instanceId>.<sessionId>` (§13.6), under the instance this plane serves.
 *  Every row this manager writes therefore sits in a subtree of its own, which is what lets its
 *  session-ledger credential be narrowed to that subtree instead of `session.*`, the whole space's
 *  session rows. This plane only ever reads and writes sessions it established itself, so it needs
 *  no key of another instance: a predecessor incarnation's rows belong to the predecessor, and the
 *  auth service's sweep is what collects them. */
export function kvManagerSessionLedger(source: KV | (() => KV), instanceId: string): SessionLedger {
  const currentKv = typeof source === "function" ? source : () => source;
  const keyOf = (sessionId: string): string => sessionLedgerKeyAt(instanceId, sessionId);
  const dec = (v: Uint8Array): SessionLedgerRow => JSON.parse(new TextDecoder().decode(v)) as SessionLedgerRow;
  const enc = (r: SessionLedgerRow): Uint8Array => new TextEncoder().encode(JSON.stringify(r));
  return {
    async read(id) {
      const e = await currentKv().get(keyOf(id));
      return e && e.operation === "PUT" ? dec(e.value) : undefined;
    },
    async createIssuing(row) {
      try {
        await currentKv().create(keyOf(row.sessionId), enc(row));
        return "created";
      } catch (e) {
        // `exists` is a CLAIM, not a shrug. Core's redemption reads it as "the issuing create-CAS
        // is the one-use" and refuses the attach with `permission-denied`, saying the session is
        // already redeemed (endpoint-session.ts). A bare catch here made every storage failure
        // say that: a publish the grant does not carry, a timeout, a dropped connection, a broker
        // that is not there. Measured on a mixed-version stack, a first attach failed that way
        // before any input, and the message gave the operator no way to tell it from a real
        // replay. So only the ONE condition that means the row is there answers `exists`.
        if (isCasLoss(e)) return "exists"; // the one-use is burned (create-only CAS lost)
        throw writeRefusal(e, keyOf(row.sessionId),
          `the issuing create for session ${row.sessionId} is ambiguous; the attach fails closed (SPEC 13.6)`);
      }
    },
    async finalizeActive(id) {
      const kv = currentKv();
      const e = await kv.get(keyOf(id));
      if (!e || e.operation !== "PUT") return false;
      const row = dec(e.value);
      if (row.state !== "issuing") return false;
      assertSessionStateTransition(row.state, "active");
      row.state = "active";
      try { await kv.update(keyOf(id), enc(row), e.revision); return true; } catch { return false; }
    },
    async transitionTerminal(id, to) {
      const kv = currentKv();
      const e = await kv.get(keyOf(id));
      if (!e || e.operation !== "PUT") return false;
      const row = dec(e.value);
      if (TERMINAL.has(row.state)) return false;
      assertSessionStateTransition(row.state, to);
      row.state = to;
      try { await kv.update(keyOf(id), enc(row), e.revision); return true; } catch { return false; }
    },
    async markRevoked(id, credId) {
      const kv = currentKv();
      const e = await kv.get(keyOf(id));
      if (!e || e.operation !== "PUT") return;
      const row = dec(e.value);
      if (credId === row.credCaller) row.revoked.caller = true;
      else if (credId === row.credServing) row.revoked.serving = true;
      else return;
      try { await kv.update(keyOf(id), enc(row), e.revision); } catch { /* the auth service's sweep retries */ }
    },
  };
}

/** The default global live-session ceiling. Configurable per manager
 *  ({@link ManagerSessionPlaneDeps.maxSessions}) because the right number is deployment-shaped: the
 *  browser console opens a session PER PANE, so a dashboard over a large mesh legitimately holds
 *  many at once, and a ceiling low enough to feel like a bound would break it. Operators set it with
   *  `--max-sessions` (`cotal supervise` / `cotal up`, or `cotal manager set` on a running one); this constant is the
   *  default when they do not. */
export const MAX_LIVE_SESSIONS_DEFAULT = 64;

export interface ManagerSessionPlaneDeps {
  space: string;
  /** The serving manager incarnation — instanceId = the managerLifecycleUid, epoch = the serve grant epoch. */
  serving: { instanceId: string; epoch: number };
  /** The manager's `sessions`-role signer + the resolver that returns its matching anchor (the
   *  manager self-signs and self-verifies its own offers). */
  signer: { keyId: string; keyPair: { sign(input: Uint8Array): Uint8Array } };
  resolveAnchor: AnchorResolver;
  /** The current sessions-bucket KV holding the `session.<id>` ledger rows (never the auth bucket). */
  ledgerKv: KV;
  /** The per-session SERVING credential seam: mint, gate-checked stage, connection open, revoke.
   *  Injected because minting needs the space auth + the §13.1 gate, which live on the Manager. */
  servingCredential: SessionServing;
  /** Session lifetime (§13.6 live-class) + the bounded flow window. */
  ttlMs: number;
  window?: number;
  /**
   * Global ceiling on concurrently live sessions; defaults to {@link MAX_LIVE_SESSIONS_DEFAULT}.
   * It is read at each use, so a change applies to the next session. Lowering it ends none.
   *
   * Redemption is caller-triggered and each session now mints a credential and opens a connection,
   * so without a ceiling an authorized caller could drive both without bound. This is deliberately
   * the plane's OWN bound rather than an inherited one: whatever route authz sits in front of
   * establishment, the process-level resource limit is a number here that can be executed against.
   *
   * RESIDUAL, NAMED: the ceiling is GLOBAL, not per caller. It protects the process, which is what
   * it is for, but it does not stop one authorized operator from exhausting it and denying sessions
   * to another. That was accepted on the grounds that only authorized operators reach redemption at
   * all — the attach face's console-token gate refuses before the establisher runs. If that gate is
   * ever relaxed, weakened, or made optional, this scoping assumption goes with it and the ceiling
   * needs a per-caller dimension.
   */
  maxSessions?: number;
  /** The pause between two looks for lost viewers, for tests. Default {@link VIEWER_CHECK_MS}. */
  viewerCheckMs?: number;
  now?(): number;
}

/** While every slot is taken, the pause between two looks at who still has a viewer. It is also the
 *  least time a viewer has to connect at first, or to come back after its link was down. */
const VIEWER_CHECK_MS = 30_000;
/** How long the broker's answer about one session is waited for. */
const VIEWER_ANSWER_MS = 2_000;

/** A target incarnation's key in {@link ManagerSessionPlane.expectEnd}'s map. A name alone would
 *  carry an expectation across a respawn that reuses it; the lifecycleUid never repeats. NUL cannot
 *  appear in either part, so the two fields cannot run together into one ambiguous key. */
const targetKey = (name: string, lifecycleUid: string): string => `${name}\u0000${lifecycleUid}`;

/** One live session's serving side: its bridge, its own connection, and the credential id the
 *  terminal must revoke by name. */
interface LiveSession {
  bridge: SessionBridge;
  nc: NatsConnection;
  credentialId: string;
  /** The subject its viewer listens on. */
  out: string;
}

/** True only when the broker itself reports that nobody listens to the session. Silence, a refusal or a
 *  link that is down is no such report. The question is a repeated credit frame, which a viewer accepts
 *  and never answers. */
async function hasNoViewer({ nc, out, bridge }: LiveSession): Promise<boolean> {
  try {
    await nc.request(out, encodeSessionFrame({ t: "credit", ack: bridge.stats().delivered }), { timeout: VIEWER_ANSWER_MS });
    return false;
  } catch (e) {
    return e instanceof RequestError && e.isNoResponders();
  }
}

export class ManagerSessionPlane {
  readonly #deps: ManagerSessionPlaneDeps;
  readonly #registry = new ManagerSessionRegistry();
  readonly #live = new Map<string, LiveSession>();
  /** The terminals open on this computer without the mesh. They count and end like the sessions above. */
  readonly #direct = new Map<DirectTerminal, SessionTarget>();
  /** What a target incarnation's pty exit means, when this manager already knows it is causing it.
   *  Written by {@link expectEnd} before the kill, read by each bridge at its exit, dropped by
   *  {@link endForTarget} on the free-slot path. */
  readonly #expectedEnd = new Map<string, AttachEndReason>();
  readonly #ledger: SessionLedger;
  #watching = false;
  /** Each session the broker last reported without a viewer, and what its connection had received when that
   *  question went out. Replaced whenever a slot comes free: then every session counts from the start. */
  #absent = new Map<LiveSession, number>();
  /** In-flight establishments that have claimed a slot but are not yet live (see {@link claimSlot}). */
  #reserved = 0;

  constructor(deps: ManagerSessionPlaneDeps) {
    this.#deps = deps;
    this.#ledger = kvManagerSessionLedger(() => deps.ledgerKv, deps.serving.instanceId);
    if (!Number.isSafeInteger(this.#maxSessions) || this.#maxSessions < 1)
      throw new Error(`maxSessions must be a positive integer; got ${JSON.stringify(deps.maxSessions)}`);
  }

  /** Mint an offer for the authenticated attach caller, enforce its one-use redemption, and stand
   *  up the PTY bridge — all atomically. Returns the HOLDER-BOUND grant (the attach reply): no URL,
   *  and it must never be logged. Throws on a redeem refusal (a foreign presenter, an already-live
   *  session, a stale serving epoch). */
  async establishAttach(
    caller: { owner: string; actor: string; uid: string },
    target: SessionTarget,
    session: AttachSession,
    /** A slot already claimed by an establisher in front of this one ({@link claimSlot}), so the
     *  reservation covers ITS side effects too (the PTY attach above all). Omitted = claim here. */
    claimed?: { release(): void },
  ): Promise<{ grant: SessionGrant }> {
    // The ceiling slot is CLAIMED here — or by the establisher in front of us, which passes its
    // claim in — and therefore before the offer mint and before any credential, connection or PTY
    // attach exists: a refused establishment costs a signature verification, never a credential, a
    // socket or an attach. The refusal names the ceiling and its value so an operator who hits it
    // knows what to raise (see ManagerSessionPlaneDeps.maxSessions for the per-caller residual).
    const slot = claimed ?? this.claimSlot();
    try {
      return await this.#establishClaimed(caller, target, session, slot);
    } finally {
      // The leak-proof backstop: EVERY exit releases, so a throw from anywhere in the body — the
      // mint included, which runs before the try below — can never strand capacity. Idempotent, so
      // it never double-counts against the release at the live-occupancy hand-off.
      slot.release();
    }
  }

  /** {@link establishAttach}'s body, under an already-claimed slot. Split out ONLY so the claim has
   *  a `finally` that covers the whole establishment, mint included. */
  async #establishClaimed(
    caller: { owner: string; actor: string; uid: string },
    target: SessionTarget,
    session: AttachSession,
    slot: { release(): void },
  ): Promise<{ grant: SessionGrant }> {
    const holderId = principalKey(caller.owner, caller.actor).key;
    // Collapsed static path: the offer is redeemed at mint, so there is no un-redeemed window for a
    // caller restart to invalidate — the holder process-epoch fence is a no-op here (user mode
    // wires the real lifecycle-registry read). serving epoch IS enforced (a successor loses).
    const holder = { id: holderId, lifecycleUid: caller.uid, processEpoch: 0 };
    const offer = mintAttachOffer({
      space: this.#deps.space,
      serving: this.#deps.serving,
      holder,
      target,
      signer: this.#deps.signer,
      ttlMs: this.#deps.ttlMs,
      ...(this.#deps.window !== undefined ? { window: this.#deps.window } : {}),
      ...(this.#deps.now ? { now: this.#deps.now() } : {}),
    });
    this.#registry.record(offer);
    const sessionId = offer.grant.sessionId;
    const serving = this.#deps.serving;
    const seam = staticRedemptionSeam({
      space: this.#deps.space,
      resolveAnchor: this.#deps.resolveAnchor,
      ledger: this.#ledger,
      serving: this.#deps.servingCredential,
      holderProcessEpoch: () => holder.processEpoch,
      servingEpoch: () => serving.epoch,
      // The HOLDER gate is a placeholder in the static path: the holder is an operator CLI, which
      // has no §13.1 lifecycle gate to observe. It fences nothing, and is not described as if it
      // does — user mode supplies the real lifecycle-registry read.
      observeHolderGate: (h) => ({ key: `holder.${h.lifecycleUid}`, revision: 1 }),
      // The SERVING gate is REAL: the credential seam observes this instance's own
      // `epgate.manager.<instanceId>` leader-served, and the stage below is revision-pinned to it.
      observeServingGate: (endpoint, instanceId) => this.#deps.servingCredential.observeGate(endpoint, instanceId),
      ...(this.#deps.now ? { now: this.#deps.now } : {}),
    });
    let cred: SessionCredential;
    let nc: NatsConnection;
    try {
      // One-use CAS + presenter-equality + the gate-pinned serving-credential stage + finalize.
      await seam.redeem(offer.grant, { id: holder.id, lifecycleUid: holder.lifecycleUid });
      // Only now is the row `active`, so only now is the credential authority (§13.6). Retrieved
      // through the serving party's own authenticated path, never out of the redemption answer.
      cred = await seam.serving(sessionId, { endpoint: offer.grant.endpoint, instanceId: serving.instanceId, epoch: serving.epoch });
      nc = await this.#deps.servingCredential.open(cred); // fails loud; there is no shared connection to fall back to
    } catch (e) {
      this.#registry.remove(sessionId);
      // A failure anywhere after the one-use was burned leaves a row that must not stay live: mark
      // it terminal and revoke whatever was staged. Best-effort — the auth service's §13.6 sweep is the
      // durable backstop, and the original refusal is what the caller must see.
      await this.#collect(sessionId, "closed").catch(() => {});
      throw e;
    }
    const bridge = serveSessionBridge({
      nc,
      grant: offer.grant,
      session,
      onEnd: () => { void this.#teardown(sessionId); },
      // Read at exit, not now: the stop that decides this reason usually happens long after the
      // session was established.
      exitReason: () => this.#expectedEnd.get(targetKey(offer.target.name, offer.target.lifecycleUid)) ?? "process-exit",
      ...(this.#deps.now ? { now: this.#deps.now } : {}),
    });
    // Occupancy transfers from the reservation to the live map with no `await` between, so the slot
    // is counted exactly once throughout and a concurrent claim can never see it free twice.
    this.#live.set(sessionId, { bridge, nc, credentialId: cred.id, out: offer.grant.subjects.out });
    slot.release();
    if (!this.#watching) void this.#endLostViewers();
    return { grant: offer.grant };
  }

  /**
   * While every slot is taken, ends the sessions whose viewer is lost. A viewer whose link dies sends no
   * `close`, and while its terminal is quiet nothing on this side fails either, so its session would hold
   * the slot for good. Lost means: the broker reported nobody there in two looks in a row, no slot came
   * free in between, and the session's connection received nothing but the broker's two answers. With a
   * free slot nobody is asked and nothing ends.
   */
  async #endLostViewers(): Promise<void> {
    this.#watching = true;
    while (this.liveSessions >= this.#maxSessions) {
      const absent = this.#absent;
      await Promise.all([...this.#live.values()].map(async (live) => {
        // A connection that has closed for good never reaches a viewer again: nothing to ask.
        if (live.nc.isClosed()) return live.bridge.end("closed");
        const before = live.nc.stats().inMsgs;
        const nobody = await hasNoViewer(live);
        if (absent !== this.#absent) return; // a slot came free meanwhile
        if (!nobody) absent.delete(live);
        else if (absent.get(live) === live.nc.stats().inMsgs - 2) live.bridge.end("closed");
        else absent.set(live, before);
      }));
      await new Promise<void>((resolve) => { setTimeout(resolve, this.#deps.viewerCheckMs ?? VIEWER_CHECK_MS).unref(); });
    }
    this.#watching = false;
  }

  /**
   * Retire one session's serving side. ORDER IS LOAD-BEARING: the connection closes FIRST and
   * unconditionally, because closing it is the immediate kill and must not be contingent on a
   * durable write succeeding. The ledger transition and the credential revoke follow; if either
   * fails the rail is already dead, the row keeps its unmarked credential id, and the auth service's sweep
   * retries exactly that id on every later pass. Idempotent.
   */
  async #teardown(sessionId: string, state: SessionTerminalState = "closed"): Promise<void> {
    const live = this.#live.get(sessionId);
    if (this.#live.delete(sessionId)) this.#absent = new Map();
    this.#registry.remove(sessionId);
    if (live) {
      try { await drainAndClose(live.nc); } catch { /* already gone */ }
    }
    await this.#collect(sessionId, state);
  }

  /** Move the ledger row terminal and revoke the serving credential by name, marking the revoke
   *  only when it SUCCEEDED (§13.6: an unmarked id is what makes the auth service's retry real). */
  async #collect(sessionId: string, state: SessionTerminalState): Promise<void> {
    let row: SessionLedgerRow | undefined;
    try { row = await this.#ledger.read(sessionId); } catch { /* unreadable: the sweep still collects it */ }
    try { await this.#ledger.transitionTerminal(sessionId, state); } catch { /* sweep backstop */ }
    if (!row) return;
    try {
      await this.#deps.servingCredential.revoke(row.credServing);
      await this.#ledger.markRevoked(sessionId, row.credServing);
    } catch {
      /* the mark stays unset — the auth service's §13.6 sweep retries exactly this id */
    }
  }

  /** Serve one terminal to a viewer on this computer, under a slot claimed with {@link claimSlot}. The caller has decided that this
   *  viewer may have it; nothing here is minted or recorded, because no other computer takes part. */
  serveDirect(target: SessionTarget, session: AttachSession, socket: Duplex, slot: { release(): void }): void {
    const terminal = serveDirectTerminal({ socket, session, exitReason: () => this.#expectedEnd.get(targetKey(target.name, target.lifecycleUid)) ?? "process-exit" });
    this.#direct.set(terminal, target);
    slot.release();
    void terminal.closed.then(() => { this.#direct.delete(terminal); this.#absent = new Map(); });
    if (!this.#watching) void this.#endLostViewers();
  }

  #directOf(name: string, lifecycleUid: string): DirectTerminal[] {
    return [...this.#direct].filter(([, target]) => target.name === name && target.lifecycleUid === lifecycleUid).map(([terminal]) => terminal);
  }

  /** How many terminals are attached to one target incarnation now. */
  terminalsOf(name: string, lifecycleUid: string): number {
    return this.#registry.forTarget(name, lifecycleUid).filter((id) => this.#live.has(id)).length + this.#directOf(name, lifecycleUid).length;
  }

  /** End every session bound to a target incarnation, with a distinct reason — the despawn/restart
   *  hook (the successor incarnation's differing epoch already refuses old-epoch redemptions; this
   *  proactively tears the live bridges down and surfaces the reason to each client). The bridge's
   *  own `onEnd` drives {@link #teardown}, so the connection and credential go with it. */
  endForTarget(name: string, lifecycleUid: string, reason: AttachEndReason): void {
    for (const id of this.#registry.forTarget(name, lifecycleUid)) this.#live.get(id)?.bridge.end(reason);
    for (const terminal of this.#directOf(name, lifecycleUid)) terminal.end(reason);
    // The slot is freed exactly once per incarnation and this runs on that path, so it is where an
    // expectation that was recorded but never used is dropped. A lifecycleUid never repeats, so a
    // leftover entry could not mislead a later seat, but it would keep the incarnation's name alive
    // in this map for the manager's whole life.
    this.#expectedEnd.delete(targetKey(name, lifecycleUid));
  }

  /** Record what the PTY exit of one target incarnation MEANS, before the kill that causes it.
   *
   *  A pty exit is the same event whether the agent ended by itself or this manager stopped it, and
   *  {@link serveSessionBridge} sees only the exit. `process-exit` alone would be wrong for a seat an
   *  operator despawned and for a child reaped because its parent left, and it would end the session
   *  before the free-slot path reports `target-despawn`. The manager knows the reason synchronously,
   *  before it kills, so it says so here and the bridge reads it at the exit. */
  expectEnd(name: string, lifecycleUid: string, reason: AttachEndReason): void {
    this.#expectedEnd.set(targetKey(name, lifecycleUid), reason);
  }

  /** End all live sessions (manager stop / drain). */
  endAll(reason: AttachEndReason): void {
    for (const live of [...this.#live.values()]) live.bridge.end(reason);
    for (const terminal of [...this.#direct.keys()]) terminal.end(reason);
  }

  /** Await every in-flight teardown (manager stop): the bridges' `onEnd` teardown is async, so a
   *  synchronous `endAll` alone would let the process exit with connections still draining. */
  async drain(reason: AttachEndReason): Promise<void> {
    this.endAll(reason);
    await Promise.all([...[...this.#live.keys()].map((id) => this.#teardown(id, "closed").catch(() => {})), ...[...this.#direct.keys()].map((terminal) => terminal.closed)]);
  }

  get liveSessions(): number {
    return this.#live.size + this.#direct.size;
  }

  /** The global ceiling in force (surfaced so an operator-facing status can report it). */
  get maxSessions(): number {
    return this.#maxSessions;
  }

  get #maxSessions(): number {
    return this.#deps.maxSessions ?? MAX_LIVE_SESSIONS_DEFAULT;
  }

  /**
   * CLAIM a session slot, or refuse loudly. ONE implementation, called by {@link establishAttach}
   * and by every establisher in front of it, so the two cannot drift into disagreeing about
   * capacity. It must run before ANY of: minting the offer, redeeming it, minting a per-session
   * credential on either side, opening a connection, or attaching the target's PTY.
   *
   * THIS RESERVES, IT DOES NOT MERELY CHECK. A bare read of the live count would be check-then-act:
   * establishment awaits a mint, a redemption and a connection before the session becomes live, so
   * two concurrent establishes at `max - 1` would both observe room, both mint credentials, and
   * both land — overshooting the ceiling by exactly the concurrency the HTTP face already has, and
   * over-minting the seed-signed credentials the ceiling exists to bound. Occupancy is therefore
   * live sessions PLUS in-flight reservations, and the increment happens with no `await` between
   * the read and the write, so on a single-threaded runtime no second establishment can interleave.
   *
   * The returned release is idempotent: the caller releases on every failure path, and
   * {@link establishAttach} releases at the same instant it records the live session, so a slot is
   * counted once and never twice.
   *
   * The message names the ceiling and its current value: an operator who hits it should not have to
   * read source to learn which knob to raise.
   */
  claimSlot(): { release(): void } {
    if (this.liveSessions + this.#reserved >= this.#maxSessions) {
      // A lowered ceiling can fill the plane without a new session, so the look for lost viewers starts here too.
      if (!this.#watching) void this.#endLostViewers();
      throw new EpEnvelopeError(
        "resource-exhausted",
        `the manager is already serving its maximum of ${this.#maxSessions} concurrent sessions (raise it with \`cotal manager set --max-sessions <n>\`, or try again in a minute: a session that has lost its viewer may have ended by then); no session was established and no credential was minted (SPEC 13.6)`,
      );
    }
    this.#reserved++;
    let released = false;
    return { release: () => { if (!released) { released = true; this.#reserved--; } } };
  }
}

/** Open the DEDICATED sessions-bucket KV a plane's ledger needs (the `session.<id>` rows live in
 *  the §13.6 session store — {@link sessionsBucket}, NOT the auth bucket). Split out so the manager
 *  can build the plane from its own bucket handle. */
export async function openSessionLedgerKv(nc: NatsConnection, bucket: string): Promise<KV> {
  return new Kvm(nc).open(bucket);
}
