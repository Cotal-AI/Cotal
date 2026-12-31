import { dialerFor, drainAndClose, standaloneConnectOpts, unansweredDial } from "@cotal-ai/core";
import { ConnectionError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import type { ControlAuth } from "../control-target.js";

type UseConnection<T> = (nc: NatsConnection, name: string) => Promise<T>;

export interface OpenConnection { readonly nc: NatsConnection; readonly name: string }

/** One broker connection for several requests to a Manager. The auth service limits how often an account connects,
 *  and otherwise each request connects for itself. */
export interface SharedConnection {
  /** The open connection. The first request dials it, and so does one that finds it closed. */
  use(dial: () => Promise<OpenConnection>): Promise<OpenConnection>;
  close(): Promise<void>;
}

export function sharedConnection(): SharedConnection {
  let current: Promise<OpenConnection> | undefined;
  return {
    use: async (dial) => {
      const before = current, held = await before?.catch(() => undefined);
      if (held && !held.nc.isClosed()) return held;
      // Requests that wait at the same time dial once.
      if (current === before) current = dial();
      return await current!;
    },
    close: async () => {
      const held = await current?.catch(() => undefined);
      current = undefined;
      if (held) await drainAndClose(held.nc, 2_000);
    },
  };
}

/** transport-node uses this error when the socket closes during connect without an OS error. */
export function isUnexplainedDialFailure(error: unknown): error is ConnectionError {
  return error instanceof ConnectionError && error.message === "error connecting - node provided an undefined error";
}

export class RosterDialFailure extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof TimeoutError ? "timed out" : "could not be established";
    super(`the broker connection ${reason} before the manager read; no manager was asked. Check the connection to the broker and retry the read`, { cause });
  }
}

/** Only classify the dial here. Errors from the callback can follow a submitted read. */
async function useConnection<T>(server: string, auth: ControlAuth, fn: UseConnection<T>, roster: boolean): Promise<T> {
  const opts = standaloneConnectOpts(auth.creds ? { creds: auth.creds, tls: auth.tls === true } : auth.bearer ? { bearer: auth.bearer, sentinelCreds: auth.sentinelCreds, tls: auth.tls === true } : { tls: auth.tls === true });
  const nc = await dialerFor(server)({ servers: server, ...opts, maxReconnectAttempts: 0 }).catch((e: unknown) => {
    if (roster && (unansweredDial(e) || isUnexplainedDialFailure(e))) throw new RosterDialFailure(e);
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
