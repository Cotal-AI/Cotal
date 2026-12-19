/**
 * The §13.6 EXPIRY SWEEP over the dedicated sessions store, run by the AUTH SERVICE.
 *
 * The sweep exists for the case the serving manager can no longer collect its own session: it
 * crashed, was killed, or lost its connection. A manager-side pass would never run in that case,
 * so the party that sweeps is the auth service, which is already the session authority (the
 * exchange, the callout and the session-connection pass all read these rows) and the only party
 * that can revoke a per-session credential whose teardown revoke failed. The manager's session
 * plane points at this sweep and runs none of its own.
 *
 * ENUMERATION HOLDS NO CONSUMER. It walks `session.>` with the leader-served `STREAM.MSG.GET`
 * (`{seq, next_by_subj}`), the same walk the session-connection pass uses over its own receipts,
 * so the sweep adds no `CONSUMER.CREATE` on that stream in any form. The walk sees DEL and PURGE
 * markers, which the bucket's own `keys()`/`watch()` filter out: a tombstoned session key is
 * REPORTED AS CORRUPTION rather than skipped, because a deleted row takes both credential ids with
 * it and no later pass could name them to retry their revoke (§13.6/§13.12).
 *
 * A pass reads at most `maxRows` keys and leaves its cursor for the next one. The cursor belongs to
 * one stream incarnation: a replaced stream or a sequence that went backwards drops it and the walk
 * restarts at the stream's first sequence, and so does reaching the end, so no row is missed
 * forever. Because a walk spread over several passes can hold a stale revision of a key whose newer
 * revision lies past the cursor, EVERY DECISION IS TAKEN ON A FRESH leader-served read of that key:
 * the walk yields subjects, and {@link kvSessionLedger} re-reads and CASes at the revision it read
 * itself.
 *
 * ORDER IS LOAD-BEARING: core's {@link sweepSessionRow} revokes a credential and only then marks it
 * on the row, so a failed revoke leaves the mark unset and every later pass retries exactly that
 * id. The sweep never deletes a row.
 */
import type { JetStreamManager, MsgRequest } from "@nats-io/jetstream";
import {
  EpEnvelopeError,
  assertLifecycleToken,
  SESSION_TERMINAL_STATES,
  sessionLedgerKey,
  sessionLedgerKeyAt,
  sessionsBucket,
  sweepSessionRow,
  type SessionSweepHooks,
} from "@cotal-ai/core";
import { kvSessionLedger, type SessionRowStore } from "./session-ledger.js";

/** Keys one pass reads, cursor carried to the next (§13.6). The session-connection pass walks its
 *  own receipts 64 at a time; a session row costs one more leader-served read than a receipt, so
 *  this walk stays at the same order of work per pass. */
export const SESSION_SWEEP_MAX_ROWS = 64;

/** How often a pass runs. A session row expires on the clock, so this is the window in which an
 *  expired session's two credentials can still be presented after the serving manager stopped being
 *  able to collect them. Thirty seconds keeps that window well inside the shortest session anyone
 *  would open while costing one `STREAM.INFO` and at most {@link SESSION_SWEEP_MAX_ROWS} reads. */
export const SESSION_SWEEP_INTERVAL_MS = 30_000;

/** The session a key names, and the serving instance a scoped key scopes it to. A key under the
 *  `session.` family that is NEITHER shape is corruption: something that does not agree with this
 *  grammar wrote it, and guessing which session it means is how a sweep collects the wrong one. */
export function parseSessionKey(key: string): { sessionId: string; instanceId?: string } {
  const parts = key.split(".");
  if (parts[0] !== "session")
    throw new EpEnvelopeError("failed-precondition", `the key ${key} is not of the session family`);
  if (parts.length === 2) {
    const sessionId = parts[1]!;
    if (sessionLedgerKey(sessionId) !== key)
      throw new EpEnvelopeError("failed-precondition", `the key ${key} does not name a session id`);
    return { sessionId };
  }
  if (parts.length === 3) {
    const instanceId = parts[1]!, sessionId = parts[2]!;
    if (sessionLedgerKeyAt(assertLifecycleToken(instanceId, "serving.instanceId"), sessionId) !== key)
      throw new EpEnvelopeError("failed-precondition", `the key ${key} does not name a serving instance and a session id`);
    return { sessionId, instanceId };
  }
  throw new EpEnvelopeError("failed-precondition", `the key ${key} has ${parts.length} segments; a session key has two or three (SPEC 13.6)`);
}

/**
 * What becomes of a row this sweep's parser refuses, and the phrase its report carries. A refused
 * row's FIELDS ARE NEVER USED TO COMPUTE A KEY: the ids are exactly what the anti-swap rules
 * validate, so routing them from a row that failed those rules would point real revoke authority
 * at coordinates the row's writer chose.
 *
 * Past its `exp` it is moved to `expired` by a revision-pinned update that changes only `state`.
 * In life it is left alone, and so is a value this code cannot read an `exp` out of: that is the
 * weaker direction deliberately, so a value nobody here understands can never end a live session.
 * The sweep's own `exp` check cannot supply the number, because it runs on a row that was already
 * parsed, so this reads `exp` out of the raw bytes and takes nothing else from them.
 */
async function endRefusedRow(kv: SessionRowStore, key: string, now: number, marginMs: number): Promise<string> {
  const entry = await kv.get(key);
  if (!entry || entry.operation !== "PUT") return "could not be parsed and is no longer a written row, so nothing was changed";
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(entry.value));
  } catch {
    return "could not be parsed and is not JSON, so nothing was changed";
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return "could not be parsed and is not an object, so there is no state to change on its own and nothing was changed";
  const o = value as Record<string, unknown>;
  const exp = o.exp;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp < 0)
    return "could not be parsed and yields no readable exp, so it is treated as in life and nothing was changed";
  if (typeof o.state === "string" && (SESSION_TERMINAL_STATES as readonly string[]).includes(o.state))
    return `could not be parsed and is already "${o.state}", so nothing was changed`;
  if (now <= exp + marginMs) return "could not be parsed and is still in life, so nothing was changed";
  await kv.update(key, new TextEncoder().encode(JSON.stringify({ ...o, state: "expired" })), entry.revision);
  return "could not be parsed and is past its exp, so only its state was changed to expired and neither of its ids was routed";
}

export interface SessionStoreSweepOptions {
  /** Leader-served reads of the sessions store (`allow_direct=false`, so `STREAM.MSG.GET`). */
  jsm: JetStreamManager;
  /** The sessions bucket, narrowed to read and CAS: the sweep transitions and marks a row and
   *  cannot remove one. A KV delete is a publish to the row's own subject with a `KV-Operation`
   *  header, so no subject grant can exclude it; this type can. */
  kv: SessionRowStore;
  space: string;
  /** Revoke one per-session credential at the key core routed it to, idempotently: the same
   *  credential-ledger seam the close path uses, so a never-staged id succeeds and an existing
   *  row's marks stay monotonic. */
  revokeCredential: SessionSweepHooks["revokeCredential"];
  /** Read a serving credential key in the AUTH store, which is a different bucket from the one
   *  this sweep walks. Core calls it only for a `<sessionId>.s` serving id. */
  readServingKey: SessionSweepHooks["readServingKey"];
  /** Where the walk starts. */
  seq: number;
  maxRows: number;
  signal: AbortSignal;
  log?: (line: string) => void;
  /** Read ONCE for the whole pass and validated there, so every row of one bounded pass is decided
   *  against the same instant and that instant is the validated one. */
  now?: () => number;
  /** Treat a row as expired only this long past its `exp`. Zero in production. */
  marginMs?: number;
  /** Called for each session row (not each marker) the walk reads. */
  onRow?: () => void;
  /** Keys already reported as corruption, so a poison row is named once and not every pass. */
  reported?: Set<string>;
}

/**
 * One bounded pass. Returns the sequence the next pass starts from, or `undefined` at the end of
 * the filter. Corruption is LOUD but LOCAL: one unreadable key is reported and the rest of the
 * prefix is still swept, because a poison row must not stop the containment of every other session.
 */
export async function sweepSessionStore(opts: SessionStoreSweepOptions): Promise<number | undefined> {
  const bucket = sessionsBucket(opts.space), prefix = `$KV.${bucket}.`;
  const now = opts.now ?? Date.now;
  // The CLOCK is trusted-path input: a malformed one expires every live row at once or spares every
  // dead one, so it is checked at this dispatch and not only where core compares it (§13.6).
  const t = now();
  if (!Number.isSafeInteger(t) || t < 0)
    throw new EpEnvelopeError("failed-precondition", `the sweep clock ${JSON.stringify(t)} is not a non-negative safe integer; a malformed clock would expire live rows or spare dead ones (SPEC 13.6)`);
  if (opts.marginMs !== undefined && (!Number.isSafeInteger(opts.marginMs) || opts.marginMs < 0))
    throw new EpEnvelopeError("failed-precondition", `the sweep margin ${JSON.stringify(opts.marginMs)} is not a non-negative safe integer (SPEC 13.6)`);
  const report = (key: string, line: string): void => {
    if (opts.reported?.has(key)) return;
    if (opts.reported) {
      if (opts.reported.size >= 1024) opts.reported.delete(opts.reported.values().next().value!);
      opts.reported.add(key);
    }
    opts.log?.(line);
  };
  let seq = opts.seq;
  for (let visited = 0; visited < opts.maxRows; visited++) {
    opts.signal.throwIfAborted();
    const message = await opts.jsm.streams.getMessage(`KV_${bucket}`, { seq, next_by_subj: `${prefix}session.>` } as unknown as MsgRequest);
    if (!message) return undefined;
    opts.signal.throwIfAborted();
    seq = message.seq + 1;
    const key = message.subject.slice(prefix.length);
    const marker = message.header?.get("KV-Operation");
    if (marker) {
      // NEVER skipped: a session row is terminal-state authority and is never deleted, so a marker
      // here means a deleted row whose two credential ids are now unnameable (§13.6/§13.12).
      report(key, `auth-plane: the session key ${key} carries a ${marker} marker; a session row is never deleted, so its credential ids can no longer be named for revocation (corruption, SPEC 13.12)`);
      continue;
    }
    opts.onRow?.();
    let coordinates: { sessionId: string; instanceId?: string };
    try {
      coordinates = parseSessionKey(key);
    } catch (e) {
      report(key, `auth-plane: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    // The walk's own copy is never acted on. The ledger re-reads this key leader-served, parses it
    // under the closed schema, refuses a row that names another serving instance than its key, and
    // pins every write to the revision IT read.
    const ledger = kvSessionLedger(opts.kv, coordinates.instanceId);
    let row;
    try {
      row = await ledger.read(coordinates.sessionId);
    } catch (e) {
      if (opts.signal.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      try {
        report(key, `auth-plane: the session row ${key} ${await endRefusedRow(opts.kv, key, t, opts.marginMs ?? 0)}: ${why}`);
      } catch (ending) {
        report(key, `auth-plane: the session row ${key} could not be parsed and could not be ended: ${ending instanceof Error ? ending.message : String(ending)} (after: ${why})`);
      }
      continue;
    }
    try {
      opts.signal.throwIfAborted();
      if (row === undefined) continue; // written and compacted away between the walk and the read
      opts.reported?.delete(key);
      const outcome = await sweepSessionRow(row,
        { ledger, revokeCredential: opts.revokeCredential, readServingKey: opts.readServingKey },
        { now: t, scoped: coordinates.instanceId !== undefined, ...(opts.marginMs !== undefined ? { marginMs: opts.marginMs } : {}) });
      // Raised HERE, in the row phase, where the line above has already cleared this key from the
      // reported set, so a marker that stays visible is named on every pass that reads the key. A
      // report in the read phase would be raised once and look identical from a single pass.
      if (outcome.corruptKey !== undefined)
        report(key, `auth-plane: the serving credential row ${outcome.corruptKey} of session ${coordinates.sessionId} carries a deletion marker; a credential-ledger row is never deleted, so the half cannot be revoked or collected (corruption, SPEC 13.12)`);
    } catch (e) {
      if (opts.signal.aborted) throw e;
      report(key, `auth-plane: the session row ${key} could not be collected: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return seq;
}

/**
 * Run bounded passes on an interval of their own until the authority stops, with one in-flight pass
 * to drain. The pass runs beside the session-connection pass rather than inside it: that one
 * follows the auth store's own position and skips its walk while the position holds still, while a
 * session row expires on the CLOCK with no write of its own, so a store nothing writes to is
 * exactly when this sweep has work.
 *
 * The cursor belongs to one stream incarnation. A replaced stream or a sequence that went backwards
 * drops it and the walk restarts at the first sequence, as does reaching the end of the filter.
 */
export function startSessionStoreSweep(opts: Pick<SessionStoreSweepOptions, "jsm" | "kv" | "space" | "revokeCredential" | "readServingKey" | "now" | "marginMs"> & {
  intervalMs: number;
  canSweep(): boolean;
  log(line: string): void;
}): () => Promise<void> {
  const abort = new AbortController();
  const reported = new Set<string>();
  let seq = 1, failureLogged = false, positionFailureLogged = false;
  let incarnation: { created: string; lastSeq: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<void> = Promise.resolve();
  const pass = async (): Promise<void> => {
    try {
      const info = await opts.jsm.streams.info(`KV_${sessionsBucket(opts.space)}`);
      positionFailureLogged = false;
      if (!incarnation || incarnation.created !== info.created || info.state.last_seq < incarnation.lastSeq) seq = 1;
      incarnation = { created: info.created, lastSeq: info.state.last_seq };
    } catch (e) {
      if (!abort.signal.aborted && !positionFailureLogged) {
        opts.log(`auth-plane: the session expiry sweep could not read the sessions stream position: ${e instanceof Error ? e.message : String(e)}; walking without it`);
        positionFailureLogged = true;
      }
      incarnation = undefined;
    }
    seq = (await sweepSessionStore({ ...opts, seq, maxRows: SESSION_SWEEP_MAX_ROWS, signal: abort.signal, log: opts.log, reported })) ?? 1;
  };
  const schedule = (): void => {
    if (abort.signal.aborted || !opts.canSweep()) return;
    timer = setTimeout(() => {
      if (abort.signal.aborted || !opts.canSweep()) return;
      flight = pass().then(() => {
        failureLogged = false;
      }, (e: unknown) => {
        if (abort.signal.aborted || !opts.canSweep() || failureLogged) return;
        opts.log(`auth-plane: the session expiry sweep failed: ${e instanceof Error ? e.message : String(e)}`);
        failureLogged = true;
      }).finally(schedule);
    }, opts.intervalMs);
    timer.unref?.();
  };
  schedule();
  return async () => {
    abort.abort();
    if (timer) clearTimeout(timer);
    await flight.catch(() => {});
  };
}
