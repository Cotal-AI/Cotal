/**
 * #2312: the identity plane's decision for a user-mode session redemption.
 *
 * On a user-auth mesh the CLI holds no seed, so it cannot mint the per-session `session-caller`
 * credential the static arm signs locally. Instead it presents its bearer identity together with the
 * session grant, and THIS module decides whether that principal may hold that one session. The
 * manager signs grants with an in-memory key the auth plane never sees, so the verifiable artifact is
 * the durable `session.<sessionId>` row the manager's redemption wrote (create-only CAS, then
 * finalized `active`), read leader-served from the dedicated sessions store. The grant's signature
 * must equal the row's `grantSig`.
 *
 * The row says a session is live. It does not say who holds it: every manager's session-ledger
 * credential can write every row of the space. So once the serving manager's service status
 * declares its session signing anchors (SPEC 13.6), the exchange verifies the presented grant
 * against them and takes the holder from the grant. A manager from a release before that field
 * declares none and is decided on the row alone until that path is removed.
 *
 * Run at the exchange (before a bearer is signed) and again at the callout mint (before the broker
 * credential exists), so a session that ends or a manager that restarts in between still refuses.
 */
import type { JetStreamManager } from "@nats-io/jetstream";
import { EpEnvelopeError, parseSessionLedgerRow, sessionLedgerKey, sessionLedgerKeyAt, sessionsBucket, verifySessionGrant, type SessionGrant, type SessionLedgerRow, type SignerAnchor } from "@cotal-ai/core";
import type { UserTokenSession } from "./token.js";

/** What the verifier reads: the leader-served session row, and the serving manager's current gate. */
interface SessionRedemptionReads {
  jsm: JetStreamManager;
  space: string;
  /** The serving manager gate's verdict for (owner, instanceId), its current process epoch, and the
   *  session anchors the manager's status declares at that epoch. */
  managerGate: (owner: string, instanceId: string) => Promise<{ verdict: string; processEpoch?: number; sessionAnchors?: readonly SignerAnchor[] }>;
}

// The row this module reads is core's, parsed by core's parser: a shape of its own here would be
// a fourth reader with a grammar the ledger and the sweep do not share.
type Row = SessionLedgerRow;

const deny = (why: string): never => {
  throw new EpEnvelopeError("permission-denied", `session redemption refused: ${why}`);
};

/** One leader-served read of a sessions-store key: the stored message, or nothing where the key has
 *  never been written. A deletion marker is a message, so a tombstoned key is present. */
async function readKey(r: SessionRedemptionReads, key: string, scope?: string): Promise<{ deleted: boolean; row: Row } | undefined> {
  const bucket = sessionsBucket(r.space);
  let m;
  try {
    m = await r.jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
  } catch (e) {
    if ((e as { code?: unknown }).code === 10037) return undefined;
    throw e;
  }
  if (!m) return undefined;
  if (m.header?.get("KV-Operation")) return { deleted: true, row: undefined as unknown as Row };
  // Core's parser, the one reader of a session row. A row it refuses refuses the MINT: this path
  // issues the caller's bearer, so reading these bytes more loosely than the ledger and the sweep
  // do would mint against a row they will not act on.
  try {
    return { deleted: false, row: parseSessionLedgerRow(m.data, key, scope) };
  } catch (e) {
    return deny(`the session row at ${key} does not validate: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The session's row. The instance-scoped key (`session.<instanceId>.<sessionId>`) is read first and
 * the bare key only where that key has never been written, so a manager that still holds the wide
 * grant cannot be read instead of the serving instance's own row. A tombstone there counts as
 * present: a session whose scoped row was deleted is gone, not one to look up elsewhere. Without an
 * instance there is no scoped key to read, and the bare key is the only one.
 */
async function readRow(r: SessionRedemptionReads, sessionId: string, instanceId?: string): Promise<Row> {
  if (instanceId !== undefined) {
    // The row is the session of the key it sits at, instance included: the parser is given the
    // scope and refuses a row naming another serving instance, which under this one's subtree
    // would be that instance's row by its own account. A refused scoped row is NOT retried at the
    // bare key, because a retry would let a poisoned scoped row fall back to a key the instance
    // rule cannot bind.
    const scoped = await readKey(r, sessionLedgerKeyAt(instanceId, sessionId), instanceId);
    if (scoped?.deleted) deny(`the session row for ${sessionId} is deleted`);
    if (scoped) return scoped.row;
  }
  const bare = await readKey(r, sessionLedgerKey(sessionId));
  if (!bare) deny(`no session row for ${sessionId}`);
  if (bare!.deleted) deny(`the session row for ${sessionId} is deleted`);
  return bare!.row;
}

/** The presented grant, verified against the anchors the serving manager's status declares, must be
 *  the grant of this row and name the row's holder, whom the caller has matched to the bearer. */
async function verifyPresentedGrant(space: string, anchors: readonly SignerAnchor[], grant: unknown, row: Row, now: number): Promise<void> {
  let verified: SessionGrant;
  try {
    verified = await verifySessionGrant(grant, { space, resolveAnchor: (keyId) => anchors.find((anchor) => anchor.keyId === keyId), now });
  } catch (e) {
    return deny(`the serving manager did not sign the presented session grant: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (verified.sessionId !== row.sessionId || verified.endpoint !== row.endpoint ||
      verified.serving.instanceId !== row.serving.instanceId || verified.serving.epoch !== row.serving.epoch)
    deny("the session grant is for another session than this row");
  if (verified.holder.id !== row.holder.principal || verified.holder.lifecycleUid !== row.holder.lifecycleUid)
    deny("the session grant names another holder than this bearer");
}

/**
 * Decide whether `principal` (owner + actor + lifecycleUid from a validated bearer) may hold the
 * session named by `claim`. `grantSig` and `grant` are present at the exchange (the presented grant)
 * and absent at the callout, which re-checks the same row by its coordinates for a bearer the
 * exchange already bound. `instanceId` selects the instance-scoped key: at the exchange it is the
 * serving instance the presented grant names, and at the callout it is the one the bearer's claim
 * carries, if any. Returns the session claim to stamp, with the expiry and the serving instance
 * taken from the ROW (unix seconds for the expiry), never from the caller, so the callout re-checks
 * the row this decision read rather than a key the caller chose. THROWS to refuse.
 */
export async function verifySessionRedemption(
  r: SessionRedemptionReads,
  principal: { owner: string; actor: string; lifecycleUid?: string },
  claim: { endpoint: string; sessionId: string; epoch: number; instanceId?: string; grantSig?: string; grant?: unknown },
  now: number = Date.now(),
): Promise<UserTokenSession> {
  const row = await readRow(r, claim.sessionId, claim.instanceId);
  // A row is the session of the key it is stored at. One that names another session would stamp that
  // session's id for the holder of this one.
  if (row.sessionId !== claim.sessionId) deny(`the row stored for session ${claim.sessionId} names another session`);
  if (row.state !== "active") deny(`session ${claim.sessionId} is "${row.state}", not active`);
  if (claim.grantSig !== undefined && row.grantSig !== claim.grantSig) deny("the presented grant is not the one this session was redeemed with");
  const holder = `${principal.owner}.${principal.actor}`;
  if (row.holder.principal !== holder) deny(`session ${claim.sessionId} was issued to ${row.holder.principal}, not ${holder}`);
  if (principal.lifecycleUid === undefined || row.holder.lifecycleUid !== principal.lifecycleUid) deny("the bearer's lifecycle is not the session holder's");
  if (row.endpoint !== claim.endpoint) deny(`session ${claim.sessionId} is on endpoint ${row.endpoint}, not ${claim.endpoint}`);
  if (row.serving.epoch !== claim.epoch) deny(`session ${claim.sessionId} is pinned to serving epoch ${row.serving.epoch}, not ${claim.epoch}`);
  if (row.exp <= now) deny(`session ${claim.sessionId} expired at ${new Date(row.exp).toISOString()}`);
  const gate = await r.managerGate(principal.owner, row.serving.instanceId);
  if (gate.verdict !== "candidate") deny(`the serving manager ${row.serving.instanceId} is ${gate.verdict}`);
  if (gate.processEpoch !== row.serving.epoch) deny(`the serving manager's epoch is ${String(gate.processEpoch)}, not the session's ${row.serving.epoch}`);
  // A manager that declares anchors at this epoch is never decided on the row alone again.
  if (gate.sessionAnchors !== undefined && claim.grantSig !== undefined)
    await verifyPresentedGrant(r.space, gate.sessionAnchors, claim.grant, row, now);
  // The stamped instance is the ROW's, never the caller's claim: a bearer carries the key its
  // session is actually stored under, so the callout's re-check reads the same row this decision
  // read. A bearer minted before this release carries none and is re-checked under the bare key.
  return { endpoint: row.endpoint, sessionId: claim.sessionId, epoch: row.serving.epoch, exp: Math.floor(row.exp / 1000), instanceId: row.serving.instanceId };
}

/** The grant fields the exchange reads, and the grant as presented. Its coordinates select the row
 *  and its signature must equal the row's. Where the serving manager declares anchors the whole
 *  grant is verified against them. */
export function grantCoordinates(raw: unknown): { endpoint: string; sessionId: string; epoch: number; instanceId: string; grantSig: string; grant: unknown } {
  const g = raw as Partial<SessionGrant> | null;
  if (!g || typeof g !== "object" || typeof g.sessionId !== "string" || typeof g.endpoint !== "string" ||
      typeof g.sig !== "string" || typeof g.serving?.epoch !== "number" || typeof g.serving.instanceId !== "string")
    throw new Error("sessionGrant is not a session grant");
  return { endpoint: g.endpoint, sessionId: g.sessionId, epoch: g.serving.epoch, instanceId: g.serving.instanceId, grantSig: g.sig, grant: raw };
}
