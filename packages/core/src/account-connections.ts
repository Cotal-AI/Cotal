import { credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { drainAndClose } from "./connection-cleanup.js";
import { dialerFor } from "./endpoint.js";
import { standaloneConnectOpts } from "./standalone-connect.js";
import { accountCensusInboxPrefix, connzRequestSubject } from "./subjects.js";

/** One connection of an account, as its broker reports it. The broker sends more with every row: the peer's
 *  address, and for a closed connection the sign-in it used. Those are dropped where the reply is read. */
export interface AccountConnection {
  /** The name the client chose for itself, so text from outside. */
  name: string;
  since: string;
  lastActivity: string;
  /** Bytes the broker keeps for this client because it could not hand them over yet. */
  pendingBytes: number;
  inMsgs: number;
  outMsgs: number;
  closedAt?: string;
  /** Why the connection ended, in the broker's words. */
  reason?: string;
}

/** `total` counts all of them, `connections` holds the first ones up to the asked limit. */
export interface AccountConnectionList {
  total: number;
  connections: AccountConnection[];
}

const OPEN = 0, CLOSED = 1;

/** Ask one broker for the open and the closed connections of one account, with a credential of
 *  `mintAccountCensusCreds`. The open ones with the most waiting bytes come first, the closed ones newest first.
 *  No request asks for user names or subscriptions. A connection the broker refused at sign-in is in no account, so
 *  it is in neither list. */
export async function readAccountConnections(opts: {
  servers: string; tls?: boolean; creds: string; accountId: string; timeoutMs?: number;
}): Promise<{ open: AccountConnectionList; closed: AccountConnectionList }> {
  const timeout = opts.timeoutMs ?? 5_000;
  const nc = await dialerFor(opts.servers)({
    servers: opts.servers,
    ...standaloneConnectOpts({ tls: opts.tls === true }),
    authenticator: credsAuthenticator(new TextEncoder().encode(opts.creds)),
    inboxPrefix: accountCensusInboxPrefix(opts.accountId),
    reconnect: false,
    maxReconnectAttempts: 0,
    timeout,
  });
  try {
    return {
      open: await list(nc, opts.accountId, { state: OPEN, sort: "pending", limit: 1024 }, timeout),
      // A closed row brings the sign-in along, so fewer of them fit into one reply.
      closed: await list(nc, opts.accountId, { state: CLOSED, sort: "stop", limit: 256 }, timeout),
    };
  } finally {
    await drainAndClose(nc);
  }
}

async function list(nc: NatsConnection, accountId: string, ask: { state: number; sort: string; limit: number }, timeout: number): Promise<AccountConnectionList> {
  const message = await nc.request(connzRequestSubject(accountId), JSON.stringify({ ...ask, auth: false, subscriptions: false }), { timeout });
  const reply = message.json<{ data?: { total?: unknown; connections?: unknown }; error?: { description?: unknown } } | null>();
  if (reply?.error) throw new Error(`the broker refused the list of connections: ${String(reply.error.description ?? "no reason given")}`);
  const { total, connections } = reply?.data ?? {};
  if (typeof total !== "number" || !Array.isArray(connections)) throw new Error("the broker's list of connections could not be read");
  return { total, connections: connections.map(connection) };
}

function connection(raw: unknown): AccountConnection {
  const row = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string): string => typeof row[key] === "string" ? row[key] : "";
  const count = (key: string): number => typeof row[key] === "number" ? row[key] : 0;
  return {
    name: text("name"), since: text("start"), lastActivity: text("last_activity"),
    pendingBytes: count("pending_bytes"), inMsgs: count("in_msgs"), outMsgs: count("out_msgs"),
    ...(text("stop") ? { closedAt: text("stop") } : {}),
    ...(text("reason") ? { reason: text("reason") } : {}),
  };
}
