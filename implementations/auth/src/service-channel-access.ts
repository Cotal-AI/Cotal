import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { assertDerivedOwnerToken, assertLifecycleToken, assertValidChannel, assertValidOwnerToken, calloutReaderId, decodeChannelGrantClaims, eventPayloadStream, historyReaderConsumer, patternInAllow, type HeldIssuerSession, type IssuedSubjectPermissions } from "@cotal-ai/core";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { readConnectionAdmission } from "./connection-records.js";
import { findManagedActor, readManagedChannelAccess } from "./ledger.js";
import { isMediatedChannelProfile } from "./live-channel-admission.js";
import { observeGate, readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { readRevocationTombstone } from "./managed-revocations.js";
import type { CalloutAuthority } from "./callout-authority.js";
import type { ExchangePolicy } from "./service-exchange-routes.js";
import { readJsonBody, refuseCapability, refuseExchange, RequestBodyError, send } from "./service-http.js";
import type { HandlerCtx } from "./service.js";

export const CHANNEL_ACCESS_PATH = "/exchange/access";
export const CHANNEL_ACCESS_ADMITTED_PATH = "/exchange/access/admitted";
const MAX_WAITS = 2048;
const MAX_SPACE_WAITS = 256;
const WAIT_MS = 25_000;
const POLL_MS = 1_000;
const MAX_CHANNELS = 256;
const NO_STORE = { "cache-control": "no-store" };
export const CHANNEL_ACCESS_RETRY = { ...NO_STORE, "retry-after": "30" };

interface ChannelLists {
  allowSubscribe: string[];
  allowPublish: string[];
}

type AccessRequest = ChannelLists & {
  owner: string; actor: string; actorToken: string; lifecycleUid: string;
};
type AccessProof = Pick<AccessRequest, "owner" | "actor" | "actorToken" | "lifecycleUid">;

type AccessObservation = NonNullable<Awaited<ReturnType<ReadManagedChannelAccess>>>;

export type ReadManagedChannelAccess = (proof: AccessProof) =>
  Promise<(ChannelLists & { revision: number; isolated: boolean }) | "unsupported" | "unavailable" | undefined>;

export type ReadAdmittedChannelAccess = (proof: AccessProof & { serverId: string; cid: number; generation: string }) =>
  Promise<IssuedSubjectPermissions | "unsupported" | "unavailable" | undefined>;

export function channelAccessReaders(opts: {
  space: string; dir: string; registry: LifecycleRegistry; reader: () => ConnectReader; issuer: HeldIssuerSession;
  assertServing: () => void; standingChannelAccess?: () => Promise<boolean>;
  callout: Pick<CalloutAuthority, "links" | "resolvePluginChannelState">;
}): { readManagedChannelAccess: ReadManagedChannelAccess; readAdmittedChannelAccess: ReadAdmittedChannelAccess } {
  const { space, dir, registry, issuer, callout, assertServing } = opts;
  const readChannelAccess: ReadManagedChannelAccess = async proof => {
    assertServing();
    try { if (await opts.standingChannelAccess?.() !== true) return "unsupported"; }
    catch { return "unavailable"; }
    const { enabled } = await callout.resolvePluginChannelState(space);
    const current = () => readManagedChannelAccess(dir, proof, enabled);
    try { if (!current()) return undefined; } catch { return undefined; }
    if (isMediatedChannelProfile(dir, { ...proof, space })) return "unsupported";
    const [head, gate] = await Promise.all([
      readLifecycleHeadForOperation(registry, proof.owner, proof.actor), observeGate(registry, proof.lifecycleUid),
    ]);
    const credentialId = head?.mapping.currentCredentialId;
    if (head?.mapping.state !== "active" || head.mapping.lifecycleUid !== proof.lifecycleUid || !credentialId || gate?.row.state !== "open") return undefined;
    try {
      await authorizeNativeCredential(opts.reader(), { owner: proof.owner, actor: proof.actor, uid: proof.lifecycleUid, credid: credentialId }, Date.now, true);
      const observed = current();
      if (!observed || observed.agentUid !== undefined && (await callout.links.linkedAgent(proof))?.agentUid !== observed.agentUid) return undefined;
      assertServing();
      const final = current();
      return final && final.agentUid === observed.agentUid && !readRevocationTombstone(dir, proof.owner, proof.actor, proof.lifecycleUid)
        ? { ...final, isolated: enabled } : undefined;
    } catch { return undefined; }
  };
  const readAdmission: ReadAdmittedChannelAccess = async proof => {
    const current = await readChannelAccess(proof);
    if (!current || typeof current === "string") return current;
    const head = await readLifecycleHeadForOperation(registry, proof.owner, proof.actor);
    const credentialId = head?.mapping.currentCredentialId;
    if (head?.mapping.lifecycleUid !== proof.lifecycleUid || head.mapping.state !== "active" || !credentialId) return undefined;
    const connection = { serverId: proof.serverId, cid: proof.cid };
    const admission = await readConnectionAdmission(registryStores(registry).jsm, space, proof.lifecycleUid, credentialId, connection);
    if (!admission || admission.mediatedChannels) return "unavailable";
    const ref = { space, owner: proof.owner, actor: proof.actor, uid: proof.lifecycleUid, generation: proof.generation };
    let permissions: IssuedSubjectPermissions;
    try { permissions = await issuer.run(async session => (await session.store.observe(ref)).evidence.permissions); }
    catch { return "unavailable"; }
    // The minted payload reader row is pinned to the broker's exact wire coordinates.
    const readerId = calloutReaderId(connection.serverId, connection.cid);
    const receiptRow = `$JS.API.CONSUMER.INFO.${eventPayloadStream(space)}.${historyReaderConsumer(readerId, 0)}`;
    if (permissions.publish.allow.mode !== "patterns" || !permissions.publish.allow.patterns.includes(receiptRow)) return "unavailable";
    const verified = await readChannelAccess(proof);
    if (!verified || typeof verified === "string") return verified;
    const channel = decodeChannelGrantClaims(permissions, space, { owner: proof.owner, actor: proof.actor, lifecycleUid: proof.lifecycleUid });
    if (!channel.read.every(row => patternInAllow(verified.allowSubscribe, row.channel, verified.isolated)) ||
        !channel.post.every(row => patternInAllow(verified.allowPublish, row.channel, verified.isolated))) return "unavailable";
    return permissions;
  };
  return { readManagedChannelAccess: readChannelAccess, readAdmittedChannelAccess: readAdmission };
}

const waiting = new Map<string, Set<string>>();
let waits = 0;

function parseProof(body: Record<string, unknown>): AccessProof {
  const invalid = () => new RequestBodyError(400, "Invalid channel access request.");
  if (typeof body.owner !== "string" || typeof body.actor !== "string" || typeof body.lifecycleUid !== "string" ||
      typeof body.actorToken !== "string" || !body.actorToken || body.actorToken.length > 256) throw invalid();
  try {
    return { owner: assertDerivedOwnerToken(body.owner), actor: assertValidOwnerToken(body.actor),
      actorToken: body.actorToken, lifecycleUid: assertLifecycleToken(body.lifecycleUid) };
  } catch { throw invalid(); }
}

function requestObject(raw: unknown, fields: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== fields)
    throw new RequestBodyError(400, "Invalid channel access request.");
  return raw as Record<string, unknown>;
}

function parseRequest(raw: unknown): AccessRequest {
  const invalid = () => new RequestBodyError(400, "Invalid channel access request.");
  const body = requestObject(raw, "actor,actorToken,allowPublish,allowSubscribe,lifecycleUid,owner");
  const channels = (input: unknown): string[] => {
    if (!Array.isArray(input) || input.length > MAX_CHANNELS) throw invalid();
    return input.map(value => {
      if (typeof value !== "string") throw invalid();
      assertValidChannel(value);
      return value;
    });
  };
  try {
    return { ...parseProof(body),
      allowSubscribe: channels(body.allowSubscribe), allowPublish: channels(body.allowPublish) };
  } catch { throw invalid(); }
}

function isWidening(prior: ChannelLists, current: ChannelLists & { isolated: boolean }): boolean {
  const contains = (held: string[], asked: string[]) => asked.every(channel => patternInAllow(held, channel, current.isolated));
  return contains(current.allowSubscribe, prior.allowSubscribe) && contains(current.allowPublish, prior.allowPublish) &&
    (!contains(prior.allowSubscribe, current.allowSubscribe) || !contains(prior.allowPublish, current.allowPublish));
}

function claimWait(space: string, subject: string): (() => void) | undefined {
  const existing = waiting.get(space);
  if (waits >= MAX_WAITS || (existing?.size ?? 0) >= MAX_SPACE_WAITS || existing?.has(subject)) return;
  const active = existing ?? new Set<string>();
  active.add(subject);
  waiting.set(space, active);
  waits++;
  return () => {
    active.delete(subject);
    waits--;
    if (active.size === 0) waiting.delete(space);
  };
}

function acceptsRequest(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx, policy: ExchangePolicy): boolean {
  if (req.method !== "POST") send(res, 405, { error: "POST only" }, NO_STORE);
  else if (req.headers.origin !== undefined) send(res, 403, { error: "browser-origin requests are not served here" }, NO_STORE);
  else if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) send(res, 415, { error: "content-type must be application/json" }, NO_STORE);
  else if (policy.requireCapability && req.headers.authorization !== `Bearer ${ctx.cap}`) refuseCapability(res, ctx, "missing/invalid exchange capability");
  else return true;
  return false;
}

function refuseProof(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx, policy: ExchangePolicy): void {
  const peer = policy.peerKey(req);
  refuseExchange(res, ctx, policy, peer, policy.throttled(ctx, peer), "refused an agent channel access check", 401,
    { error: "The managed lifecycle or its grant could not be verified." });
}

export async function handleAdmittedChannelAccess(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx, policy: ExchangePolicy): Promise<void> {
  if (!ctx.readAdmittedChannelAccess) return send(res, 404, { error: "Admitted channel access is unsupported." }, NO_STORE);
  if (!acceptsRequest(req, res, ctx, policy)) return;
  const body = requestObject(await readJsonBody(req), "actor,actorToken,cid,generation,lifecycleUid,owner,serverId");
  const { serverId, cid, generation } = body;
  if (typeof serverId !== "string" || !/^N[A-Z2-7]{55}$/.test(serverId) || typeof cid !== "number" || !Number.isSafeInteger(cid) || cid < 1 ||
      typeof generation !== "string" || !/^[a-f0-9]{32}$/.test(generation)) throw new RequestBodyError(400, "Invalid admission coordinates.");
  const result = await ctx.readAdmittedChannelAccess({ ...parseProof(body), serverId, cid, generation });
  if (res.destroyed || res.writableEnded) return;
  if (result === "unsupported") return send(res, 404, { error: "Admitted channel access is unsupported." }, NO_STORE);
  if (result === "unavailable") return send(res, 503, { error: "Admitted channel access could not be verified." }, CHANNEL_ACCESS_RETRY);
  if (!result) return refuseProof(req, res, ctx, policy);
  send(res, 200, result, NO_STORE);
}

export async function handleChannelAccess(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx, policy: ExchangePolicy,
  releaseArrival?: () => void): Promise<void> {
  if (!ctx.readManagedChannelAccess) return send(res, 404, { error: "Channel access notice is unsupported." }, NO_STORE);
  if (!acceptsRequest(req, res, ctx, policy)) return;

  const request = parseRequest(await readJsonBody(req));
  const read = () => ctx.readManagedChannelAccess!(request);
  const answer = (view: AccessObservation | undefined, ended: boolean): boolean => {
    if (res.destroyed || res.writableEnded) return true;
    if (view === "unsupported") send(res, 404, { error: "Channel access notice is unsupported." }, NO_STORE);
    else if (view === "unavailable") send(res, 503, { error: "Channel access could not be verified." }, CHANNEL_ACCESS_RETRY);
    else if (!view) refuseProof(req, res, ctx, policy);
    else if (isWidening(request, view)) send(res, 200, { revision: view.revision }, NO_STORE);
    else if (ended) { res.writeHead(204, NO_STORE); res.end(); }
    else return false;
    return true;
  };

  const initial = await read();
  if (answer(initial, false)) return;
  if (!initial || typeof initial === "string") return;
  const release = claimWait(ctx.space, `${request.owner}.${request.actor}.${request.lifecycleUid}`);
  if (!release) return send(res, 503, { error: "No channel access wait is available." }, CHANNEL_ACCESS_RETRY);
  const stop = new AbortController();
  const closed = () => stop.abort();
  res.once("close", closed);
  releaseArrival?.();
  // Leave time for the final authority read within the waiting budget.
  const deadline = performance.now() + WAIT_MS - 1_000;
  const spaceWait = AbortSignal.timeout(WAIT_MS);
  let observedRevision = initial.revision;
  try {
    while (!res.destroyed && !res.writableEnded) {
      await delay(Math.max(0, Math.min(POLL_MS, deadline - performance.now())), undefined, { signal: stop.signal });
      // Re-read proof and effective authority at release, even when the wait simply expired.
      const expired = performance.now() >= deadline;
      if (!expired) {
        const row = findManagedActor(ctx.dir, request.owner, request.actor);
        if (row?.lifecycleUid === request.lifecycleUid && (row.restrictionRevision ?? 0) === observedRevision) continue;
      }
      const current = await observationWithinWait(read(), spaceWait, stop.signal);
      if (answer(current, performance.now() >= deadline)) return;
      if (current && typeof current !== "string") observedRevision = current.revision;
    }
  } catch (error) {
    if (spaceWait.aborted && !res.destroyed && !res.writableEnded) {
      send(res, 503, { error: "The channel access check did not finish." }, CHANNEL_ACCESS_RETRY);
      return;
    }
    if (!stop.signal.aborted) throw error;
  } finally {
    res.off("close", closed);
    release();
  }
}

async function observationWithinWait<T>(read: Promise<T>, deadline: AbortSignal, closed: AbortSignal): Promise<T> {
  const signal = AbortSignal.any([deadline, closed]);
  let cancel!: () => void;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    })]);
  } finally { signal.removeEventListener("abort", cancel); }
}
