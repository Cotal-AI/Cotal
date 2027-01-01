import { CotalEndpoint, DEV_OWNER, PLUGIN_CHANNEL_ROOT, type ChannelRegistryRead, channelBucket, chatStream, credsClaims, dialerFor, dmStream, isPublishPermissionDenied, isStreamNotFound, mintCreds, newIdentity, presenceBucket, standaloneConnectOpts, subjectMatches, taskStream } from "@cotal-ai/core";
import { CommandFailure, endpointAuth, spaceStreamsExpected, type Connection } from "@cotal-ai/workspace";
import { jetstreamManager } from "@nats-io/jetstream";
import { NoRespondersError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { c } from "../ui.js";
import { connectOrExit, connectOrThrow } from "./connect.js";
import { brokerStoreWrite, storeWriteRepair, storeWriteRestart } from "./broker-store-health.js";
import { streamsAbsent } from "./space-streams.js";
import { DIAL_TIMEOUT_MS, DialNotAdmitted, dialWithRetry, notAdmittedRefusal } from "@cotal-ai/workspace/control";

/**
 * A one-shot, write-capable connection for the headless commands that touch the live mesh
 * (`dm`/`msg`/`ask`, and `personas list --running`). Resolution + creds + reachability all go through
 * the shared `connectOrExit` (so these work from any directory, and an explicit `--creds` is a raw
 * off-registry connection). Opens a transient endpoint that never joins the roster, does the one
 * thing, stops. USER-mode meshes ride the same call: `connectOrExit` hands back bearer + sentinel
 * and {@link endpointAuth} spreads whichever material arrived.
 */

export interface ConnectValues {
  space?: string;
  server?: string;
  creds?: string;
}

/** Resolve where to connect + with what credentials (`--creds` → raw off-registry; user-auth mesh →
 *  login/bearer material; else the running mesh's minted least-privilege OPERATOR creds — self-scoped
 *  publish + presence/channel read, no broad manager). Fail-loud — an unresolved registry or an
 *  unreachable/auth-mismatched broker exits with one sentence, never degrades. */
export async function resolveConnect(values: ConnectValues): Promise<Connection> {
  return connectOrExit(values, "operator");
}

/** Whether this connection may read a KV bucket with one batched Direct Get, whose request subject
 *  is the bare stream. An open mesh may. A user bearer may: the auth service mints its connection
 *  with the agent profile, which carries that read on the presence bucket and the channel registry.
 *  A static credential may when its own grant allows that subject: the operator credential this
 *  machine mints and an agent credential from `cotal auth mint` do. */
export function batchedRead(conn: Connection, bucket: string): boolean {
  if (conn.creds === undefined) return true;
  const subject = `$JS.API.DIRECT.GET.KV_${bucket}`;
  const pub = credsClaims(conn.creds).nats?.pub;
  return (pub?.allow ?? []).some((row) => subjectMatches(row, subject)) && !(pub?.deny ?? []).some((row) => subjectMatches(row, subject));
}

/** Only a confirmed legacy route makes a saved entry under ext an active chat setting.
 *  Keep the raw registry for edits. This read needs neither presence nor stream inventory. */
export async function chatRegistryForDisplay(conn: Connection, registry: ChannelRegistryRead): Promise<ChannelRegistryRead> {
  const reserved = (name: string) => name === PLUGIN_CHANNEL_ROOT || name.startsWith(`${PLUGIN_CHANNEL_ROOT}.`);
  if (!Object.keys(registry.channels ?? {}).some(reserved) && !registry.undecodable?.some(row => reserved(row.key))) return registry;
  if (!conn.creds && !conn.bearer) return registry;
  const reader = new CotalEndpoint({
    space: conn.space, servers: conn.server, ...endpointAuth(conn), card: { kind: "endpoint", name: "channel" },
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    readChannelRoutingProjection: true, readOnce: true, transportConnectTimeoutMs: DIAL_TIMEOUT_MS,
  });
  reader.on("error", () => {});
  try {
    await reader.start();
    if (reader.channelRoutingMode() === "legacy") return registry;
    const channels = Object.fromEntries(Object.entries(registry.channels ?? {}).filter(([name]) => !reserved(name)));
    const undecodable = registry.undecodable?.filter(row => !reserved(row.key));
    return { defaults: registry.defaults, channels, ...(undecodable?.length ? { undecodable } : {}) };
  } finally { await reader.stop(); }
}

/** A JetStream request that no responder answered: the stream it names is not on the broker, or the
 *  broker's JetStream is stopped. */
function noResponders(e: unknown): boolean {
  return e instanceof NoRespondersError;
}

/** Read the destination stream on a separate connection, even if the original endpoint failed to
 *  start. Use the existing observer grant for chat and the existing provisioner grant for DM and
 *  task stream info. Without trust material the connection's own credential asks. An unread stream
 *  is neither evidence of absence nor evidence that the operator disabled publish acknowledgements. */
export async function streamStateAt(conn: Connection, name: string): Promise<"present" | "no-publish-ack" | "missing" | "unread"> {
  let probe: NatsConnection | undefined;
  try {
    const profile = name === dmStream(conn.space) || name === taskStream(conn.space) ? "provisioner" : "observer";
    const auth = conn.auth ? { creds: await mintCreds(conn.auth, newIdentity(), profile) } : endpointAuth(conn);
    probe = await dialerFor(conn.server)({ servers: conn.server, ...standaloneConnectOpts({ ...auth, tls: conn.tls === true }), reconnect: false, timeout: DIAL_TIMEOUT_MS });
    const { config } = await (await jetstreamManager(probe)).streams.info(name);
    if (config?.name !== name) return "unread";
    return config.no_ack === true ? "no-publish-ack" : "present";
  } catch (e) {
    return isStreamNotFound(e) ? "missing" : "unread";
  } finally {
    await probe?.close().catch(() => {});
  }
}

/** The refusal for what `conn`'s broker is confirmed to have lost: every stream, as a space delete
 *  leaves it, or only the presence bucket, as a broker restart leaves it. Undefined when it lost
 *  neither or could not be asked. */
async function lostStreams(conn: Connection): Promise<CommandFailure | undefined> {
  const chat = await streamStateAt(conn, chatStream(conn.space));
  if (chat === "missing") return streamsAbsent(conn);
  if (chat === "unread" || await streamStateAt(conn, `KV_${presenceBucket(conn.space)}`) !== "missing") return undefined;
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the broker of ${conn.space} has no presence bucket, which is kept in memory and lost when the broker restarts; the space's messages are still stored`, {
    target: { space: conn.space },
    remedy: `run \`${storeWriteRestart(conn.root, conn.space, conn.server)}\` ${conn.root ? `in ${conn.root}` : "where this space's stack runs"}, which creates it again`,
  });
}

/** The refusal for a read of `conn`'s space that found a stream missing ({@link lostStreams}).
 *  Undefined for any other failure. */
export async function missingStreams(conn: Connection, error: unknown): Promise<CommandFailure | undefined> {
  if (!isStreamNotFound(error) || !spaceStreamsExpected(conn.space, conn.mode)) return undefined;
  return lostStreams(conn);
}

/** The refusal for a space whose broker answered no read of it while its chat stream was not found
 *  missing. nats-server stops JetStream after a store write it could not make and keeps the streams in
 *  its store, so the write failure this machine's broker logged names the cause and the repair. */
function jetStreamUnanswered(conn: Connection): CommandFailure {
  const failed = conn.root ? brokerStoreWrite(conn.root, conn.space) : undefined;
  if (failed?.state === "write-failed")
    return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the broker of ${conn.space} has answered no JetStream request since it logged a store write failure at ${failed.at}: ${failed.cause}${failed.path ? ` (${failed.path})` : ""}; nats-server stops JetStream after such a write and keeps the streams and their history in its store`, {
      target: { space: conn.space },
      remedy: `${storeWriteRepair(failed, conn.root, conn.space)}, then restart the broker with \`cotal down --yes\` and \`${storeWriteRestart(conn.root, conn.space, conn.server)}\` in ${conn.root}, which keeps the history`,
    });
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the broker of ${conn.space} answered no JetStream read, and the space's streams were not found missing`, { target: { space: conn.space }, remedy: "run `cotal status`, which names a store write failure its broker logged on this machine; after a broker restart, run `cotal up`, which creates the presence bucket that the restart lost" });
}

/** Open a transient endpoint: it holds the roster and channel registry on return but never registers
 *  itself, binds no inbox, and consumes no channels. The caller stops it. A connection that may read
 *  both buckets with a batched Direct Get ({@link batchedRead}) reads them once, leaving no watch
 *  consumer behind. Any other, such as a user bearer or an agent credential passed with `--creds`,
 *  watches them and waits for the presence replay; the consumer lasts until the broker's inactive
 *  threshold. `presenceOnly` holds the roster alone and opens no channel registry, so only the
 *  presence bucket's grant decides whether it is read once. `watch` keeps the requested watches on
 *  an authenticated connection, for a caller that reports the watch's own state (`cotal who`) and
 *  waits for the presence replay on its own bound. `throwOnRefusal` hands connection refusals to the
 *  command kernel, and `report` takes endpoint errors and warnings instead of printing them. A
 *  credential the broker will not let read a bucket is refused with `PERMISSION_DENIED`. */
export async function openTransient(
  values: ConnectValues,
  name: string,
  opts: { throwOnRefusal?: boolean; senderActor?: string; watch?: boolean; presenceOnly?: boolean; readChannelRoutingProjection?: boolean; report?: (level: "error" | "warning", e: Error) => void } = {},
): Promise<{ ep: CotalEndpoint; space: string; connection: Connection; readOnce: boolean }> {
  const conn = opts.throwOnRefusal ? await connectOrThrow(values, "operator", { operatorActor: opts.senderActor }) : await resolveConnect(values);
  // Match the principal just minted by this connection's account signer, never a launch identity.
  // Raw credentials and user-mode retain their existing path.
  const senderPrincipal = opts.senderActor !== undefined && conn.auth && conn.creds
    ? { owner: DEV_OWNER, actor: opts.senderActor } : undefined;
  const open = conn.creds === undefined && conn.bearer === undefined;
  const once = open || (!opts.watch && batchedRead(conn, presenceBucket(conn.space)) &&
    (opts.presenceOnly || batchedRead(conn, channelBucket(conn.space))));
  const report = opts.report ?? ((level, e) => console.error(level === "error" ? c.red("! " + e.message) : c.yellow("! " + e.message)));
  // A connect the broker refuses or does not complete in time sends nothing, so it is tried again
  // with a new endpoint. What a failed attempt reported is dropped with it; a failure after the
  // connection opened is not retried and reaches the handling below as it was.
  let ep!: CotalEndpoint;
  try {
    ep = await dialWithRetry(async () => {
      let opened = false;
      const held: ["error" | "warning", Error][] = [];
      const attempt = new CotalEndpoint({
        space: conn.space,
        servers: conn.server,
        ...endpointAuth(conn),
        channels: [],
        consume: false,
        registerPresence: false,
        watchPresence: true,
        watchChannels: !opts.presenceOnly,
        readChannelRoutingProjection: opts.readChannelRoutingProjection,
        readOnce: once,
        transportConnectTimeoutMs: DIAL_TIMEOUT_MS,
        onConnection: () => { opened = true; },
        // Display name only. The wire principal comes from the resolved static credential or user
        // bearer; on an open mesh the endpoint self-mints it. Process environment never supplies
        // authority for an operator command.
        card: { name, kind: "endpoint", ...senderPrincipal },
      });
      attempt.on("error", (e: Error) => { if (opened) report("error", e); else held.push(["error", e]); });
      attempt.on("warning", (e: Error) => { if (opened) report("warning", e); else held.push(["warning", e]); });
      try {
        await attempt.start();
        if (!once && !opts.watch) await attempt.waitForPresenceSnapshot();
      } catch (e) {
        await attempt.stop().catch(() => {});
        throw opened ? new AfterOpen(e) : e;
      }
      for (const [level, e] of held) report(level, e);
      return attempt;
    });
  } catch (raw) {
    if (raw instanceof DialNotAdmitted) throw notAdmittedRefusal(raw, `space "${conn.space}"`, "the command's request was not sent", { space: conn.space }, conn.mode === "user");
    const e = raw instanceof AfterOpen ? raw.cause : raw;
    if (conn.bearer === undefined && !opts.watch && isPublishPermissionDenied(e)) {
      const denied = opts.presenceOnly ? "the presence bucket" : "the presence or channel registry";
      const required = opts.presenceOnly ? "the presence bucket" : "both";
      throw new CommandFailure("refused", "PERMISSION_DENIED", `this identity may not read ${denied} of ${conn.space}: ${(e as Error).message}`, {
        target: { space: conn.space },
        remedy: values.creds === undefined ? `use a credential that may read ${required} in ${conn.space}` : `run it without --creds to use the credential this machine records for ${conn.space}, or use one that may read ${required}`,
      });
    }
    // The user's connection is minted by the space's auth service. One that refuses the batched read
    // predates the agent profile row that grants it; the command never falls back to a watch.
    if (conn.bearer !== undefined && once && isPublishPermissionDenied(e))
      throw new CommandFailure("refused", "PERMISSION_DENIED", `the connection the auth service of ${conn.space} minted for your user may not read ${opts.presenceOnly ? "the presence bucket" : "the presence bucket or the channel registry"} with one batched read: ${(e as Error).message}`, {
        target: { space: conn.space },
        remedy: `update the auth service of ${conn.space} to a release whose agent profile grants $JS.API.DIRECT.GET.KV_${(opts.presenceOnly ? presenceBucket : channelBucket)(conn.space)}`,
      });
    // A one-time read is a Direct Get, which nothing answers when the bucket's stream is gone, and
    // nothing answers either while the broker's JetStream is stopped, as nats-server stops it after a
    // store write it could not make. Only a stream's own not-found says that it is gone.
    if (once && noResponders(e)) throw await lostStreams(conn) ?? jetStreamUnanswered(conn);
    // A watch opens its bucket first, so it is told the stream is missing.
    const missing = await missingStreams(conn, e);
    if (missing) throw missing;
    if (once && raw instanceof AfterOpen && e instanceof TimeoutError) {
      const registry = opts.presenceOnly ? "presence" : "presence or channel registry";
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the broker connection opened, but the ${registry} read timed out`, {
        target: { space: conn.space }, cause: e, remedy: "Check the broker's JetStream health, then retry.",
      });
    }
    throw e;
  }
  return { ep, space: conn.space, connection: conn, readOnce: once };
}

/** A failure after the transient endpoint's connection opened, which is not a refused or timed-out
 *  connect and is not retried. */
class AfterOpen extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}
