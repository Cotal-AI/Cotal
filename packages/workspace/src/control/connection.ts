import { dialerFor, drainAndClose, standaloneConnectOpts } from "@cotal-ai/core";
import { ConnectionError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import type { ControlAuth } from "../control-target.js";

type UseConnection<T> = (nc: NatsConnection, name: string) => Promise<T>;

/** transport-node uses this error when the socket closes during connect without an OS error. */
export function isUnexplainedDialFailure(error: unknown): error is ConnectionError {
  return error instanceof ConnectionError && error.message === "error connecting - node provided an undefined error";
}

export class RosterDialFailure extends Error {
  constructor(cause: TimeoutError | ConnectionError) {
    const reason = cause instanceof TimeoutError ? "timed out" : "could not be established";
    super(`the broker connection ${reason} before the manager read; no manager was asked. Check the connection to the broker and retry the read`, { cause });
  }
}

/** Only classify the dial here. Errors from the callback can follow a submitted read. */
async function useConnection<T>(server: string, auth: ControlAuth, fn: UseConnection<T>, roster: boolean): Promise<T> {
  const opts = standaloneConnectOpts(auth.creds ? { creds: auth.creds, tls: auth.tls === true } : auth.bearer ? { bearer: auth.bearer, sentinelCreds: auth.sentinelCreds, tls: auth.tls === true } : { tls: auth.tls === true });
  const nc = await dialerFor(server)({ servers: server, ...opts, maxReconnectAttempts: 0 }).catch((e: unknown) => {
    if (roster && (e instanceof TimeoutError || isUnexplainedDialFailure(e))) throw new RosterDialFailure(e);
    throw e;
  });
  try { return await fn(nc, String(opts.name)); } finally { await drainAndClose(nc); }
}

/** Open one short-lived connection to the selected broker for a control operation. */
export function withControlConnection<T>(server: string, auth: ControlAuth, fn: UseConnection<T>): Promise<T> {
  return useConnection(server, auth, fn, false);
}

export function withRosterConnection<T>(server: string, auth: ControlAuth, fn: UseConnection<T>): Promise<T> {
  return useConnection(server, auth, fn, true);
}
