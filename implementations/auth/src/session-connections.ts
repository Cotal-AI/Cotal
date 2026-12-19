import { createHmac, timingSafeEqual } from "node:crypto";
import type { JetStreamManager, MsgRequest } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { fromPublic } from "@nats-io/nkeys";
import { EP_AUTH_MARKER_TTL_MS, assertLifecycleToken, epAuthBucket, parsePrincipalKey, sessionLedgerKey, sessionLedgerKeyAt, sessionsBucket, type EvictionResult, type KickTarget, type SessionLedgerRow } from "@cotal-ai/core";
import type { NativeIssuance } from "./native-issuance.js";

/** Auth-host authenticated issuance evidence, including the session revision observed at release. */
interface SessionConnection {
  sessionId: string;
  principal: string;
  lifecycleUid: string;
  connection: KickTarget;
  releaseAfter: number;
  sessionRevision: number;
  /** The serving instance whose scoped key the observed row was read at, where the bearer's claim
   *  named one. A receipt written without it is reconciled against the bare key alone. */
  instanceId?: string;
}
interface SignedSessionConnection { v: 1; row: SessionConnection; mac: string }
const PREFIX = "sessionconn.";
const markerTtl = `${EP_AUTH_MARKER_TTL_MS / 1000}s`;
const MAX_PENDING_EVICTIONS = 4;

function signature(secret: string, space: string, key: string, row: SessionConnection): Buffer {
  return createHmac("sha256", secret).update(JSON.stringify(["cotal-session-connection-v1", space, key, row])).digest();
}
function validateRow(raw: unknown): SessionConnection {
  const r = raw as SessionConnection | null;
  if (r && typeof r === "object" && r.instanceId !== undefined) assertLifecycleToken(r.instanceId, "session serving instance");
  if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).length !== (r.instanceId === undefined ? 6 : 7) ||
    typeof r.sessionId !== "string" || typeof r.principal !== "string" || typeof r.lifecycleUid !== "string" ||
    !r.connection || !/^N[A-Z2-7]{55}$/.test(r.connection.serverId) || !Number.isSafeInteger(r.connection.cid) || r.connection.cid <= 0 ||
    !Number.isSafeInteger(r.releaseAfter) || r.releaseAfter <= 0 || !Number.isSafeInteger(r.sessionRevision) || r.sessionRevision <= 0)
    throw new Error("session connection evidence is malformed");
  sessionLedgerKey(r.sessionId);
  parsePrincipalKey(r.principal);
  assertLifecycleToken(r.lifecycleUid, "session holder lifecycle");
  return r;
}
function sessionState(raw: unknown, row: Pick<SessionConnection, "sessionId" | "principal" | "lifecycleUid">): SessionLedgerRow {
  const state = raw as SessionLedgerRow | null;
  if (!state || state.sessionId !== row.sessionId || state.holder?.principal !== row.principal || state.holder.lifecycleUid !== row.lifecycleUid ||
    !["issuing", "active", "closed", "expired", "superseded", "retired"].includes(state.state) || !Number.isSafeInteger(state.exp))
    throw new Error("session connection authority does not match its recorded holder");
  return state;
}

/** The session's stored row, read at the instance-scoped key first and at the bare key only where
 *  that key has never been written. A deletion marker is returned as it is read, so a tombstoned
 *  scoped key ends the session instead of sending the read to the bare key (§13.6). */
async function readSession(
  authority: { jsm: JetStreamManager; space: string },
  sessionId: string,
  instanceId: string | undefined,
): Promise<Awaited<ReturnType<JetStreamManager["streams"]["getMessage"]>> | undefined> {
  const bucket = sessionsBucket(authority.space), stream = `KV_${bucket}`;
  const at = async (key: string) => {
    try {
      return await authority.jsm.streams.getMessage(stream, { last_by_subj: `$KV.${bucket}.${key}` });
    } catch (e) {
      if ((e as { code?: unknown }).code === 10037) return undefined;
      throw e;
    }
  };
  if (instanceId !== undefined) {
    const scoped = await at(sessionLedgerKeyAt(instanceId, sessionId));
    if (scoped) return scoped;
  }
  return at(sessionLedgerKey(sessionId));
}

/** Persist signed broker coordinates only after observing the caller's live session authority. */
export async function recordSessionConnection(kv: KV, issuance: NativeIssuance, authority: { jsm: JetStreamManager; space: string; secret: string }): Promise<void> {
  const { token, connection } = issuance;
  if (token.act.view !== "session-caller") return;
  if (!connection || !token.act.session || !token.act.lifecycleUid) throw new Error("session connection evidence requires broker coordinates and session authority");
  fromPublic(issuance.userNkey);
  const key = `${PREFIX}${issuance.userNkey}`;
  const session = await readSession(authority, token.act.session.sessionId, token.act.session.instanceId);
  if (!session || session.header?.get("KV-Operation")) throw new Error("session connection requires an existing active session");
  const row = validateRow({ sessionId: token.act.session.sessionId, principal: `${token.owner}.${token.act.actor}`,
    lifecycleUid: token.act.lifecycleUid, connection, releaseAfter: Date.now(), sessionRevision: session.seq,
    ...(token.act.session.instanceId !== undefined ? { instanceId: token.act.session.instanceId } : {}) });
  const state = sessionState(session.json(), row);
  if (state.state !== "active" || state.exp <= Date.now()) throw new Error("session connection requires an existing active session");
  const evidence: SignedSessionConnection = { v: 1, row, mac: signature(authority.secret, authority.space, key, row).toString("base64url") };
  try {
    await kv.create(key, JSON.stringify(evidence));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`could not record the terminal session connection: ${reason}. Restore auth-store writes and open a new terminal session`, { cause: error });
  }
}

/** Reconcile bounded leader reads. Invalid evidence is quarantined; transient failures retain rows and advance. */
export async function reconcileSessionConnections(opts: {
  jsm: JetStreamManager; kv: KV; space: string; secret: string; seq: number; maxRows: number; releaseWindowMs: number; signal: AbortSignal;
  log?: (line: string) => void;
  transient?: () => void;
  /** Called for each receipt row (not each purge marker) the walk reads. */
  onRow?: () => void;
  retryLogged?: Set<string>;
  retries?: Map<string, { nextAt: number; delayMs: number }>;
  evict(principal: string, connections: KickTarget[]): Promise<EvictionResult>;
}): Promise<number | undefined> {
  const bucket = epAuthBucket(opts.space), prefix = `$KV.${bucket}.`;
  const forget = (key: string) => { opts.retries?.delete(key); opts.retryLogged?.delete(key); };
  const retry = (key: string, diagnostic?: string) => {
    opts.transient?.();
    if (diagnostic && !opts.retryLogged?.has(key)) {
      opts.log?.(diagnostic);
      if (opts.retryLogged) {
        if (opts.retryLogged.size >= 1024) opts.retryLogged.delete(opts.retryLogged.values().next().value!);
        opts.retryLogged.add(key);
      }
    }
    if (opts.retries) {
      const delayMs = Math.min((opts.retries.get(key)?.delayMs ?? 1000) * 2, 30_000);
      if (!opts.retries.has(key) && opts.retries.size >= 1024) opts.retries.delete(opts.retries.keys().next().value!);
      opts.retries.set(key, { nextAt: Date.now() + delayMs, delayMs });
    }
  };
  const pending = new Set<Promise<void>>();
  const evictEnded = async (key: string, revision: number, row: SessionConnection): Promise<void> => {
    try {
      // Only an observation started after the release window can prove that no late socket remains.
      const releaseWindowClosed = Date.now() > row.releaseAfter + opts.releaseWindowMs;
      const result = await opts.evict(row.principal, [row.connection]);
      if (opts.signal.aborted) return;
      if (!result.verifiedGone) { retry(key); return; }
      if (!releaseWindowClosed) return;
      await opts.kv.purge(key, { previousSeq: revision, ttl: markerTtl });
      forget(key);
    } catch {
      if (!opts.signal.aborted) retry(key);
    }
  };
  let seq = opts.seq;
  try {
    for (let visited = 0; visited < opts.maxRows; visited++) {
      opts.signal.throwIfAborted();
      const message = await opts.jsm.streams.getMessage(`KV_${bucket}`, { seq, next_by_subj: `${prefix}${PREFIX}>` } as unknown as MsgRequest);
      if (!message) return undefined;
      opts.signal.throwIfAborted();
      seq = message.seq + 1;
      const key = message.subject.slice(prefix.length);
      if (message.header?.get("KV-Operation")) { forget(key); continue; }
      opts.onRow?.();
      if ((opts.retries?.get(key)?.nextAt ?? 0) > Date.now()) continue;
      let row: SessionConnection;
      try {
        fromPublic(key.slice(PREFIX.length));
        const signed = message.json<SignedSessionConnection>();
        if (signed?.v !== 1 || typeof signed.mac !== "string") throw new Error("session connection evidence is unsigned");
        row = validateRow(signed.row);
        const expected = signature(opts.secret, opts.space, key, row), actual = Buffer.from(signed.mac, "base64url");
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error("session connection evidence authentication failed");
      } catch {
        try {
          await opts.kv.purge(key, { previousSeq: message.seq, ttl: markerTtl });
          forget(key);
          opts.log?.("auth-plane: quarantined invalid session connection evidence");
        } catch { retry(key); }
        continue;
      }
      try {
        const session = await readSession(opts, row.sessionId, row.instanceId);
        opts.signal.throwIfAborted();
        // A verified receipt proves a real session revision was observed before access was released.
        if (session && session.seq < row.sessionRevision) {
          retry(key, `auth-plane: session authority revision ${session.seq} precedes authenticated receipt revision ${row.sessionRevision}; evidence retained for retry`);
          continue;
        }
        let ended = !session || !!session.header?.get("KV-Operation");
        if (!ended) {
          let raw: SessionLedgerRow;
          try {
            raw = session!.json<SessionLedgerRow>();
            if (!raw || typeof raw !== "object" || typeof raw.sessionId !== "string" ||
              typeof raw.holder?.principal !== "string" || typeof raw.holder.lifecycleUid !== "string" ||
              !["issuing", "active", "closed", "expired", "superseded", "retired"].includes(raw.state) || !Number.isSafeInteger(raw.exp))
              throw new Error("invalid session authority");
          } catch {
            retry(key, "auth-plane: session authority is unreadable; authenticated evidence retained for retry");
            continue;
          }
          opts.retryLogged?.delete(key);
          // The receipt was written only after the row matched it. A row that now names another holder or
          // session has ended this one, so its recorded connection is evicted like any other ended session.
          try {
            const state = sessionState(raw, row);
            ended = state.state !== "active" || state.exp <= Date.now();
          } catch { ended = true; }
        }
        if (!ended) { forget(key); continue; }
        if (pending.size >= MAX_PENDING_EVICTIONS) await Promise.race(pending);
        opts.signal.throwIfAborted();
        const flight = evictEnded(key, message.seq, row).finally(() => { pending.delete(flight); });
        pending.add(flight);
      } catch (e) {
        if (opts.signal.aborted) throw e;
        retry(key);
      }
    }
    return seq;
  } finally {
    await Promise.all(pending);
    opts.signal.throwIfAborted();
  }
}

/**
 * Run bounded passes until the authority stops, with one in-flight pass to drain. A pass reads the
 * auth stream's position (creation time and last sequence) first and walks the receipts only when
 * something may have changed: the position moved, the walk of this cycle met a receipt or has not
 * reached the end, a retry is pending, or the position could not be read. Every receipt is a write
 * to that stream, so a receipt written after the last walk's position read moves the position.
 *
 * A cycle is the walk from sequence 1 to the end of one stream incarnation, over as many passes as
 * the row cap needs. Only an empty cycle that began at sequence 1 of the incarnation whose position
 * the pass read lets later passes skip the walk. A replaced stream, a sequence that went backwards
 * drop the cursor and the proof, and the walk restarts at sequence 1. Writes inside one incarnation
 * never restart a cycle. An unreadable position proves nothing and is reported once; the bounded
 * walk goes on without it and the next readable position is compared with the last one read.
 */
export function startSessionConnectionSweep(opts: Pick<Parameters<typeof reconcileSessionConnections>[0], "jsm" | "kv" | "space" | "secret" | "releaseWindowMs" | "evict"> & {
  canSweep(): boolean;
  log(line: string): void;
}): () => Promise<void> {
  const abort = new AbortController();
  const retryLogged = new Set<string>();
  const retries = new Map<string, { nextAt: number; delayMs: number }>();
  let seq = 1, delayMs = 1000, failureLogged = false, positionFailureLogged = false;
  let cycle: { created: string; lastSeq: number; rows: number } | undefined, emptyAt: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<void> = Promise.resolve();
  const readPosition = async (): Promise<{ created: string; lastSeq: number } | undefined> => {
    try {
      const info = await opts.jsm.streams.info(`KV_${epAuthBucket(opts.space)}`);
      positionFailureLogged = false;
      return { created: info.created, lastSeq: info.state.last_seq };
    } catch (e) {
      if (!abort.signal.aborted && !positionFailureLogged) {
        opts.log(`auth-plane: session connection sweep could not read the auth stream position: ${e instanceof Error ? e.message : String(e)}; walking without it`);
        positionFailureLogged = true;
      }
      return undefined;
    }
  };
  const pass = async (): Promise<void> => {
    const position = await readPosition();
    const at = position && `${position.created}:${position.lastSeq}`;
    if (!position) emptyAt = undefined;
    else if (!cycle || cycle.created !== position.created || position.lastSeq < cycle.lastSeq) { seq = 1; cycle = { ...position, rows: 0 }; emptyAt = undefined; }
    else cycle.lastSeq = position.lastSeq;
    if (at !== undefined && at === emptyAt && retries.size === 0) return;
    emptyAt = undefined;
    if (cycle && seq === 1) cycle.rows = 0;
    const run = cycle;
    seq = (await reconcileSessionConnections({ ...opts, seq, maxRows: 64, signal: abort.signal, retryLogged, retries, onRow: () => { if (run) run.rows++; } })) ?? 1;
    if (run && run.rows === 0 && seq === 1) emptyAt = at;
  };
  const schedule = (): void => {
    if (abort.signal.aborted || !opts.canSweep()) return;
    timer = setTimeout(() => {
      if (abort.signal.aborted || !opts.canSweep()) return;
      flight = pass().then(() => {
        delayMs = 1000;
        failureLogged = false;
      }, (e: unknown) => {
        delayMs = Math.min(delayMs * 2, 30_000);
        if (abort.signal.aborted || !opts.canSweep() || failureLogged) return;
        opts.log(`auth-plane: session connection eviction failed: ${e instanceof Error ? e.message : String(e)}`);
        failureLogged = true;
      }).then(schedule);
    }, delayMs);
  };
  schedule();
  return async () => { clearTimeout(timer); abort.abort(new Error("auth session sweep stopped")); await flight; };
}
