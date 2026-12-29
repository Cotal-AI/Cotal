import {
  EpEnvelopeError, RUN_NOT_HOSTED_DETAIL_KIND, RUN_READ_LIMIT, RUN_READ_WAIT_MS, assertValidChannel, channelInAllow, channelRoute, chatStream, isConcreteChannel, rejectionText,
  type ChannelRoute, type RemoteRunReadRequest, type RemoteRunReadResult, type RunAdmission, type RunAdmissionView,
} from "@cotal-ai/core";
import type { LinkReader } from "./agent-link-reader.js";
import { currentChannelReads } from "./ledger.js";
import type { ObserveManagerGate } from "./managed-agent-enrollment.js";
import { authenticateRegisteredManager, parseRegisteredRunRequest, runRequestError } from "./manager-authority.js";
import type { BoundRead, ReadRunChannel } from "./run-channel-reader.js";

const WHAT = "manager run read";

/** Closed parser for {@link RemoteRunReadRequest}. */
export function parseRemoteRunReadRequest(raw: unknown): RemoteRunReadRequest {
  const registered = parseRegisteredRunRequest(raw, "manager-run-read", WHAT, ["read"]);
  const { read } = raw as { read?: unknown };
  if (read === null || typeof read !== "object" || Array.isArray(read)) runRequestError(WHAT, "requires read");
  const { runId, channel, after, waitMs, limit, ...rest } = read as Record<string, unknown>;
  for (const key of Object.keys(rest)) runRequestError(WHAT, `has unknown field read.${key}`);
  if (typeof runId !== "string" || !/^run-[0-9a-f]{32}$/.test(runId)) runRequestError(WHAT, "requires read.runId");
  if (typeof channel !== "string" || !isConcreteChannel(channel)) runRequestError(WHAT, "requires one concrete read.channel");
  try { assertValidChannel(channel as string); } catch (error) { runRequestError(WHAT, `names an invalid channel: ${rejectionText(error)}`); }
  const whole = (name: string, value: unknown, least: number, most: number): Record<string, number> => {
    if (value === undefined) return {};
    if (!Number.isSafeInteger(value) || (value as number) < least || (value as number) > most) runRequestError(WHAT, `requires read.${name} to be a whole number from ${least} to ${most}`);
    return { [name]: value as number };
  };
  return { v: 1, kind: "manager-run-read", ...registered, read: {
    runId: runId as string, channel: channel as string,
    ...whole("after", after, 0, Number.MAX_SAFE_INTEGER - 1), ...whole("waitMs", waitMs, 0, RUN_READ_WAIT_MS), ...whole("limit", limit, 1, RUN_READ_LIMIT),
  } };
}

/** What the issuing host reads for one answer. */
export interface RunReadHost {
  space: string;
  endpoint: string;
  accountPublicKey: string;
  proofSecret: string | Uint8Array;
  dir: string;
  links: LinkReader;
  observeManagerGate: ObserveManagerGate;
  /** Refuses an unknown run as `permission-denied`, and one it cannot read as `unavailable`. */
  readAdmission: (runId: string) => Promise<RunAdmissionView>;
  readRunState: (runId: string) => Promise<string | undefined>;
  readLifecycle: (owner: string, actor: string) => Promise<{ mapping: { lifecycleUid: string; state: string } } | undefined>;
  resolvePluginChannelState: (space: string) => Promise<{ enabled: boolean }>;
  readChannel: ReadRunChannel;
  bound: BoundRead;
  /** Refuses as `unavailable` once the service found a fault or closes. */
  refuseIfFenced: () => void;
}

/** One channel read for an admitted run (SPEC 14.8). What the host cannot read is `unavailable`, never a no. */
export async function answerRemoteRunRead(host: RunReadHost, owner: string, request: unknown): Promise<RemoteRunReadResult> {
  const r = parseRemoteRunReadRequest(request);
  const { runId, channel, after, waitMs = 0, limit = RUN_READ_LIMIT } = r.read;
  // Whatever is wrong with the manager's registration, it says nothing about the read. So it never goes out under a
  // code that a refusal of the read itself has.
  await authenticateRegisteredManager(r, { ...host, owner }, "run read").catch((error: unknown) => {
    throw error instanceof EpEnvelopeError && error.code !== "unavailable" ? new EpEnvelopeError("permission-denied", error.message, undefined, "not-executed") : error;
  });
  const answer = { v: 1, kind: "manager-run-read", requestId: r.requestId, runId, channel } as const;
  const route = await authorizedRoute(host, owner, r);
  if (route === undefined) return { ...answer, authorized: false };
  return host.bound(owner, runId, async () => {
    const page = await host.readChannel(route, { after, waitMs, limit }).catch((error: unknown) => { throw unreadable("the channel's stream", error); });
    // The right may have gone since. What was read leaves the host only on a yes given now.
    const may = await authorizedRoute(host, owner, r) !== undefined;
    // So may the service itself: a read is open for as long as ten seconds.
    host.refuseIfFenced();
    return may ? { ...answer, authorized: true, ...page } : { ...answer, authorized: false };
  });
}

/** Where the channel is read, or `undefined` when the run's starter may not read it now: the run is not revoked, the
 *  channel was within the starter's reads at admission, and it is within the reads this host would issue to that
 *  lifecycle now. */
async function authorizedRoute(host: RunReadHost, owner: string, { instanceId, read: { runId, channel } }: RemoteRunReadRequest): Promise<ChannelRoute | undefined> {
  // One refusal for a run that does not exist, one on another instance and one of another owner.
  const notHosted = () => new EpEnvelopeError("permission-denied", "this manager hosts no such run", [{ kind: RUN_NOT_HOSTED_DETAIL_KIND }], "not-executed");
  const { admission, revoked } = await host.readAdmission(runId).catch((error: unknown) => {
    throw error instanceof EpEnvelopeError && error.code === "permission-denied" ? notHosted() : unreadable("the run's admission", error);
  });
  if (admission.instanceId !== instanceId || admission.caller.owner !== owner) throw notHosted();
  if (revoked !== undefined) return undefined;
  const { enabled } = await host.resolvePluginChannelState(host.space).catch((error: unknown) => { throw unreadable("the space's channel routing", error); });
  if (!await starterReads(host, admission, channel, enabled)) return undefined;
  const state = await host.readRunState(runId).catch((error: unknown) => { throw unreadable("the run's record", error); });
  if (state !== "running") throw new EpEnvelopeError("failed-precondition", `run ${runId} is not running, so nothing is read for it`, undefined, "not-executed");
  let route: ChannelRoute;
  try { route = channelRoute(host.space, "*", "*", channel, enabled ? "isolated" : "legacy"); }
  catch (error) { return runRequestError(WHAT, `names an invalid channel: ${rejectionText(error)}`); }
  if (route.stream !== chatStream(host.space))
    throw new EpEnvelopeError("failed-precondition", "it is a plugin channel, and those are not read for workflow runs yet", undefined, "not-executed");
  return route;
}

async function starterReads(host: RunReadHost, { caller, delegation }: RunAdmission, channel: string, enabled: boolean): Promise<boolean> {
  if (!channelInAllow(delegation?.allowSubscribe ?? [], channel, enabled)) return false;
  try {
    const head = await host.readLifecycle(caller.owner, caller.actor);
    if (head?.mapping.state !== "active" || head.mapping.lifecycleUid !== caller.uid) return false;
    return channelInAllow(await currentChannelReads(host.dir, host.links, caller, enabled) ?? [], channel, enabled);
  } catch (error) { throw unreadable("the current channel reads of the run's starter", error); }
}

function unreadable(what: string, error: unknown): EpEnvelopeError {
  return new EpEnvelopeError("unavailable", `${what} cannot be read: ${rejectionText(error)}`, undefined, "not-executed");
}
