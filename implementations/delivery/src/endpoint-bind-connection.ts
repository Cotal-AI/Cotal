/**
 * What a delivery-served endpoint's serve connection is doing, as its own status events say (SPEC 13.1).
 *
 * The connection dials with `ignoreAuthErrorAbort`, so an authorization error on a still-valid key keeps
 * retrying instead of closing the client for good. That also means a revoked key never closes by itself:
 * every refused reconnect is one more `error` status. So the binder reads the status stream:
 *  - the first `disconnect` or `error`, whichever comes first, makes the connection `retrying` (with the
 *    time and the last error), and a `reconnect` makes it `serving` again;
 *  - an authorization error is a trigger to read the credential's own ledger row, at most every 5 s while
 *    errors continue; the credential is retired only when that read succeeds and the row is exactly
 *    `revoked`. Any other outcome keeps it held, reported as retrying;
 *  - at the credential's own `exp` it is retired with the expiry as the cause;
 *  - a close the binder did not ask for retires it with that cause.
 * `serveState` reports `bound: true` only while a credential is held AND its connection is `serving`.
 */
import type { NatsConnection } from "@nats-io/transport-node";
import { epAuthBucket, epcredRowKey, credentialIdOf, parseLedgerRow, credsClaims } from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";

/** The serve connection's state, from its own status events. */
export type ServeConnection =
  | { connection: "serving" }
  | { connection: "retrying"; since: string; lastError: string }
  | { connection: "closed" };

/** Why a held credential was retired by its own connection's evidence, not by a replacement or quiesce. */
export type RetireCause = string;

const ROW_CHECK_INTERVAL_MS = 5_000;

const isAuthError = (e: Error | undefined): boolean =>
  e !== undefined && /authorization|authentication|revoked/i.test(`${e.message} ${(e as { code?: unknown }).code ?? ""}`);

/** Read the credential's own ledger row: `"revoked"` only on a successful read of a row whose state is
 *  exactly `revoked`; every other outcome (unreadable, absent, another key, active) keeps it held. */
export async function ledgerRowRevoked(jsm: JetStreamManager, args: { space: string; endpoint: string; instanceId: string; creds: string }): Promise<boolean> {
  const bucket = epAuthBucket(args.space);
  const key = epcredRowKey(args.endpoint, args.instanceId, credentialIdOf(args.creds));
  try {
    const m = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
    if (!m || m.header?.get("KV-Operation")) return false;
    const row = parseLedgerRow(m.data, key);
    if (row.credentialKey !== undefined && row.credentialKey !== credsClaims(args.creds).sub) return false;
    return row.state === "revoked";
  } catch {
    return false;
  }
}

/** Follow one serve connection's status events and its credential's expiry. `retire` is called once,
 *  with the cause, when the credential must be unbound; `stop` ends the watch without retiring. */
export function watchServeConnection(
  nc: NatsConnection,
  args: { creds: string; rowRevoked: () => Promise<boolean>; retire: (cause: RetireCause) => void; endpoint: string; log: (line: string) => void },
): { state: () => ServeConnection; stop: () => void } {
  let state: ServeConnection = { connection: "serving" };
  // Read through a function: the status loop's writes are in other closures, so a direct read narrows.
  const current = (): ServeConnection => state;
  let stopped = false;
  let lastRowCheck = 0;
  let checking = false;
  const retire = (cause: string): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(expiry);
    args.retire(cause);
  };
  const retrying = (lastError: string): void => {
    const cur = current();
    state = cur.connection === "retrying" ? { ...cur, lastError } : { connection: "retrying", since: new Date().toISOString(), lastError };
  };
  const checkRow = (): void => {
    const now = Date.now();
    if (checking || now - lastRowCheck < ROW_CHECK_INTERVAL_MS) return;
    checking = true;
    lastRowCheck = now;
    void args.rowRevoked().then((revoked) => {
      if (revoked) retire("the serve credential's ledger row is revoked");
    }).finally(() => { checking = false; });
  };
  const exp = credsClaims(args.creds).exp;
  const expiry = setTimeout(() => retire(`the serve credential expired at ${new Date((exp ?? 0) * 1000).toISOString()}`),
    exp === undefined ? 2 ** 31 - 1 : Math.min(2 ** 31 - 1, Math.max(0, exp * 1000 - Date.now())));
  expiry.unref?.();
  void (async () => {
    for await (const s of nc.status()) {
      if (stopped) return;
      if (s.type === "disconnect") {
        const cur = current();
        retrying(cur.connection === "retrying" ? cur.lastError : "disconnected");
      } else if (s.type === "reconnect") state = { connection: "serving" };
      else if (s.type === "error") {
        retrying(s.error.message);
        if (isAuthError(s.error)) checkRow();
      }
    }
  })().catch(() => undefined);
  void nc.closed().then((err) => {
    state = { connection: "closed" };
    retire(`the serve connection closed${err ? `: ${err.message}` : ""}`);
  });
  return {
    state: current,
    stop: () => { stopped = true; clearTimeout(expiry); },
  };
}

/** The credential the binder holds, as `serveState` reports it beside the connection. */
export interface HeldCredential {
  credentialFingerprint: string;
  epoch: number;
  adoptionOpId: string;
}

/** `serveState`'s reply. With `bound: true`, `state` is the bound state as before, and `connection` is
 *  `serving`. With `bound: false`, `cause` is always set, so an older reader prints "not serving"; a held
 *  credential whose connection is not serving is reported beside it. */
export type ServeStateReply<S extends { credentialFingerprint: string; epoch: number; adoptionOpId: string } = { credentialFingerprint: string; epoch: number; adoptionOpId: string }> =
  | { bound: true; state: S; connection: "serving"; credential: HeldCredential }
  | { bound: false; cause: string; connection?: "retrying" | "closed"; since?: string; lastError?: string; credential?: HeldCredential };

/** Compose `serveState` from what the binder holds and its connection's state. */
export function serveStateReply<S extends { credentialFingerprint: string; epoch: number; adoptionOpId: string }>(
  endpoint: string,
  held: { state: S; connection: ServeConnection } | undefined,
  unbound: string,
): ServeStateReply<S> {
  if (!held) return { bound: false, cause: unbound };
  const credential = { credentialFingerprint: held.state.credentialFingerprint, epoch: held.state.epoch, adoptionOpId: held.state.adoptionOpId };
  const c = held.connection;
  if (c.connection === "serving") return { bound: true, state: held.state, connection: "serving", credential };
  if (c.connection === "closed") return { bound: false, cause: `${endpoint}: the serve connection is closed`, connection: "closed", credential };
  return { bound: false, cause: `${endpoint}: retrying since ${c.since}: ${c.lastError}`, connection: "retrying", since: c.since, lastError: c.lastError, credential };
}
