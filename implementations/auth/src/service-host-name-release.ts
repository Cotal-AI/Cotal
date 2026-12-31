import { contractDigest, EpEnvelopeError } from "@cotal-ai/core";
import { nameBindingRef, parseServiceNameRow, projectServiceName, readRestoredServiceNameEvidence, restoredNameNeedsRelease, serviceNameKey, serviceNameScopeKey, serviceNameRowBytes,
  type NameContext, type NameRelease, type StoredServiceName } from "./native-service-name.js";
import { denied, read, S2A_MAX_REDECIDE, serviceHostOperationId, type Arms, type Live } from "./service-host-kernel.js";
import { bounded, held, write, type Ctx } from "./service-write.js";
import { closed, digest, endpointName, hexN, owner, pick } from "./service-host-records.js";
import type { ServiceHostRequest, ServiceNameBindingRef, ServiceNameView } from "./service-host-contract.js";

type ClaimScopeRequest = Extract<ServiceHostRequest, { operation: "name-claim-scope" }>;
type ReleaseRequest = Extract<ServiceHostRequest, { operation: "name-release" }>;
type BindRequest = Extract<ServiceHostRequest, { operation: "name-bind" }>;
type Scope = NameContext & { v: 1; kind: "service-name-scope"; endpoint: string; binding: ServiceNameBindingRef;
  scope: "space"; claimReference: string; requestId: string; requestDigest: string; at: number };
type ReleaseState = Extract<StoredServiceName, { state: string }>;
type Closure = NameContext & { endpoint: string; owner: string; binding: ServiceNameBindingRef };
type Audit = { v: 1; kind: "name-release"; state: "releasing" | "released"; at: number; requester: string;
  requestId: string; owner: string; endpoint: string; binding: ServiceNameBindingRef; membership: number };
type Member = { state: "active"; spaceOwner: boolean } | { state: "ended"; revision: number };
type ReleaseRequestRow = NameContext & { v: 1; kind: "service-name-release-request"; endpoint: string;
  owner: string; binding: ServiceNameBindingRef; release: NameRelease; expected: number; terminal: boolean };

/** Trusted deployment composition. `retireAndClose` must durably retire credentials and close requests
 * for this binding, including a fence that survives consumer recreation and restore. A completed step
 * must stay complete while the name is unbound. Elapsed time, a broker's silence, or a retained copy
 * cannot supply evidence. Stock auth supplies no implementation of this authority. */
export interface ServiceNameReleaseAuthority {
  compatibleHosts(): Promise<boolean>;
  verifyNameClaim(claim: NameContext & { endpoint: string; owner: string; claimReference: string }): Promise<boolean>;
  membership(person: string): Promise<Member | undefined>;
  appendAudit(entry: Audit): Promise<void>;
  retireAndClose(binding: Closure): Promise<{
    credentialsRetired: boolean;
    allBrokersClosed: boolean;
    requestsTerminalAndFenced: boolean;
  }>;
}

const enc = new TextEncoder();
export const serviceNameReleaseRequestKey = (operationId: string): string => `servicenamerelease.${hexN(operationId, 32)}`;
const sameBinding = (a: ServiceNameBindingRef, b: ServiceNameBindingRef): boolean => a.revision === b.revision && a.requestId === b.requestId;
const unavailable = () => { throw new EpEnvelopeError("unavailable", "service name release evidence is unavailable"); };

function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new EpEnvelopeError("failed-precondition", "expected a positive service name record coordinate");
  return value;
}

function parseScope(raw: unknown): Scope {
  const o = closed(raw, ["v", "kind", "accountPublicKey", "space", "endpoint", "binding", "scope", "claimReference", "requestId", "requestDigest", "at"]);
  const b = closed(o.binding, ["revision", "requestId"]);
  if (o.v !== 1 || typeof o.accountPublicKey !== "string" || typeof o.space !== "string" ||
      typeof o.claimReference !== "string" || !o.claimReference || o.claimReference.length > 512 || /[\u0000-\u001f]/.test(o.claimReference))
    throw new EpEnvelopeError("failed-precondition", "invalid service name scope record");
  return { v: 1, kind: pick(o.kind, ["service-name-scope"] as const), accountPublicKey: o.accountPublicKey, space: o.space,
    endpoint: endpointName(o.endpoint), binding: { revision: positive(b.revision), requestId: hexN(b.requestId, 32) },
    scope: pick(o.scope, ["space"] as const), claimReference: o.claimReference, requestId: hexN(o.requestId, 32), requestDigest: digest(o.requestDigest), at: positive(o.at) };
}

const inContext = (ctx: Ctx, endpoint: string, value: NameContext & { endpoint: string }): boolean =>
  value.accountPublicKey === ctx.h.accountPublicKey && value.space === ctx.h.space && value.endpoint === endpoint;

async function name(ctx: Ctx, endpoint: string) {
  const found = await read(ctx, serviceNameKey(endpoint), "name", parseServiceNameRow);
  if (found.state === "value" && !inContext(ctx, endpoint, found.row)) held("name-foreign", ctx.step);
  return found;
}

async function scope(ctx: Ctx, endpoint: string) {
  const found = await read(ctx, serviceNameScopeKey(endpoint), "name-scope", parseScope);
  if (found.state === "value" && !inContext(ctx, endpoint, found.row)) held("name-scope-foreign", ctx.step);
  return found;
}

function parseReleaseRequestRow(raw: unknown): ReleaseRequestRow {
  const o = closed(raw, ["v", "kind", "accountPublicKey", "space", "endpoint", "owner", "binding", "release", "expected", "terminal"]);
  const b = closed(o.binding, ["revision", "requestId"]), r = closed(o.release, ["requester", "requestId", "requestDigest", "at", "membership"]);
  if (o.v !== 1 || typeof o.accountPublicKey !== "string" || typeof o.space !== "string" || typeof o.terminal !== "boolean")
    throw new EpEnvelopeError("failed-precondition", "invalid service name release request record");
  return { v: 1, kind: pick(o.kind, ["service-name-release-request"] as const), accountPublicKey: o.accountPublicKey, space: o.space,
    endpoint: endpointName(o.endpoint), owner: owner(o.owner), binding: { revision: positive(b.revision), requestId: hexN(b.requestId, 32) },
    release: { requester: owner(r.requester), requestId: hexN(r.requestId, 32), requestDigest: digest(r.requestDigest), at: positive(r.at), membership: positive(r.membership) },
    expected: positive(o.expected), terminal: o.terminal };
}

const readReleaseRequest = (ctx: Ctx, key: string) => read(ctx, key, "name-release-request", parseReleaseRequestRow);
const sameRelease = (a: NameRelease, b: NameRelease): boolean => a.requestId === b.requestId && a.requestDigest === b.requestDigest &&
  a.requester === b.requester && a.membership === b.membership && a.at === b.at;

export async function discoverReleaseForBind(ctx: Ctx, endpoint: string, expectedRevision: number): Promise<string | undefined> {
  const found = await name(ctx, endpoint);
  return found.state === "value" && found.revision === expectedRevision && "state" in found.row && found.row.state === "released"
    ? serviceHostOperationId(ctx.h.space, found.row.release.requestId) : undefined;
}

async function finishReleasedRequest(ctx: Ctx, key: string, released: Live<ReleaseState>, binding: ServiceNameBindingRef,
  request: Live<ReleaseRequestRow>): Promise<number | "moved"> {
  const row = released.row;
  if (row.state !== "released" || !inContext(ctx, row.endpoint, request.row) || request.row.owner !== row.owner ||
      !sameRelease(request.row.release, row.release) || !sameBinding(request.row.binding, binding) ||
      binding.requestId !== row.requestId || binding.revision > request.row.expected || request.row.expected >= released.revision)
    return held("unavailable", ctx.step, "the released name and the release request do not name the same binding");
  if (request.row.terminal) return request.revision;
  return write(ctx, "auth", key, enc.encode(JSON.stringify({ ...request.row, terminal: true })),
    { revision: request.revision, preimage: request.bytes }, async () => {
      const current = await name(ctx, row.endpoint);
      if (current.state !== "value" || current.revision !== released.revision || !("state" in current.row) || current.row.state !== "released" ||
          !sameRelease(row.release, current.row.release)) held("conflict", ctx.step);
      const assertion = await scope(ctx, row.endpoint);
      if (assertion.state !== "value" || !sameBinding(assertion.row.binding, binding) || assertion.row.claimReference !== row.claimReference)
        held("conflict", ctx.step);
    });
}

/** This writes an assertion only. Authorization paths read the name row, never the scope row. */
export async function assertServiceNameScope(ctx: Ctx, req: ClaimScopeRequest): Promise<Arms | { state: "recorded"; binding: ServiceNameBindingRef }> {
  const { endpoint, binding, claimReference } = req.input;
  const requestDigest = contractDigest(req);
  for (let n = 0; n < S2A_MAX_REDECIDE; n++) {
    const found = await name(ctx, endpoint);
    if (found.state !== "value" || "state" in found.row || !sameBinding(binding, nameBindingRef(found.row, found.revision)) ||
        claimReference !== found.row.claimReference || await restoredNameNeedsRelease(ctx.h.registry, found.row, found.revision)) return denied("conflict");
    const prior = await scope(ctx, endpoint);
    if (prior.state === "value") {
      if (prior.row.requestId === req.requestId) return prior.row.requestDigest === requestDigest && sameBinding(binding, prior.row.binding)
        ? { state: "recorded", binding } : denied("conflict");
      if (prior.row.binding.revision >= binding.revision) return denied("conflict");
    }
    const row: Scope = { v: 1, kind: "service-name-scope", accountPublicKey: ctx.h.accountPublicKey, space: ctx.h.space,
      endpoint, binding, claimReference, scope: "space", requestId: req.requestId, requestDigest, at: Date.now() };
    const saved = await write(ctx, "auth", serviceNameScopeKey(endpoint), enc.encode(JSON.stringify(row)), prior.state === "absent"
      ? { create: true } : { revision: prior.revision, preimage: prior.bytes }, async () => {
        const current = await name(ctx, endpoint);
        if (current.state !== "value" || current.revision !== found.revision || "state" in current.row) held("conflict", ctx.step);
      });
    if (saved !== "moved") return { state: "recorded", binding };
  }
  return held("contention", ctx.step);
}

export async function bindOrRebindServiceName(ctx: Ctx, req: BindRequest, authority?: ServiceNameReleaseAuthority): Promise<Arms | { state: "bound"; binding: ServiceNameView }> {
  const { endpoint, owner: expectedOwner, claimReference, expectedRevision } = req.input;
  const requestDigest = contractDigest(req), bytes = serviceNameRowBytes(ctx.h, req);
  for (let n = 0; n < S2A_MAX_REDECIDE; n++) {
    if (authority && (await readReleaseRequest(ctx, serviceNameReleaseRequestKey(serviceHostOperationId(ctx.h.space, req.requestId)))).state !== "absent")
      return denied("conflict");
    const found = await name(ctx, endpoint);
    if (found.state === "value" && !("state" in found.row)) {
      const row = found.row;
      if (await restoredNameNeedsRelease(ctx.h.registry, row, found.revision)) return denied("name-bound");
      if (row.requestId === req.requestId && row.requestDigest === requestDigest && row.owner === expectedOwner && row.claimReference === claimReference)
        return { state: "bound", binding: projectServiceName(row, found.revision) };
      return denied(row.requestId === req.requestId ? "conflict" : "name-bound");
    }
    if (found.state === "value") {
      if (!authority || !("state" in found.row) || found.row.state !== "released" || found.revision !== expectedRevision)
        return denied(expectedRevision === 0 ? "name-bound" : "unsupported");
      if (found.row.requestId === req.requestId || found.row.release.requestId === req.requestId) return denied("conflict");
      const key = serviceNameReleaseRequestKey(serviceHostOperationId(ctx.h.space, found.row.release.requestId));
      const release = await readReleaseRequest(ctx, key), assertion = await scope(ctx, endpoint);
      if (release.state !== "value" || assertion.state !== "value" || assertion.row.claimReference !== found.row.claimReference) return denied("unavailable");
      if (await finishReleasedRequest(ctx, key, { ...found, row: found.row }, assertion.row.binding, release) === "moved") continue;
    } else if (expectedRevision !== 0) return denied("unsupported");
    await write(ctx, "auth", serviceNameKey(endpoint), bytes, found.state === "absent" ? { create: true } : { revision: found.revision, preimage: found.bytes },
      authority ? async () => {
        if (await evidence(ctx, () => authority.verifyNameClaim({
          accountPublicKey: ctx.h.accountPublicKey, space: ctx.h.space, endpoint, owner: expectedOwner, claimReference,
        })) !== true) held("name-claim-required", ctx.step);
      } : undefined);
  }
  return held("contention", ctx.step);
}

async function evidence<T>(ctx: Ctx, load: () => Promise<T>): Promise<T> {
  const answer = await bounded(ctx, load);
  if (!answer.ok) return unavailable();
  return answer.value;
}

async function activeOwner(ctx: Ctx, authority: ServiceNameReleaseAuthority, requester: string): Promise<boolean> {
  const person = await evidence(ctx, () => authority.membership(requester));
  return person?.state === "active" && person.spaceOwner === true;
}

async function endedMembership(ctx: Ctx, authority: ServiceNameReleaseAuthority, row: StoredServiceName, revision: number): Promise<number | undefined> {
  const restored = await evidence(ctx, () => readRestoredServiceNameEvidence(ctx.h.registry, row, revision));
  if (restored?.released) return positive(restored.endedMembership);
  const member = await evidence(ctx, () => authority.membership(row.owner));
  return member?.state === "ended" ? positive(member.revision) : undefined;
}

async function writeRelease(ctx: Ctx, authority: ServiceNameReleaseAuthority, row: ReleaseState, binding: ServiceNameBindingRef,
  prior: { revision: number; bytes: Uint8Array }, first: boolean, request?: { key: string; row: ReleaseRequestRow }): Promise<number | "moved"> {
  const { endpoint, owner: boundOwner, release, state } = row;
  const audit: Audit = { v: 1, kind: "name-release", state, at: release.at, requester: release.requester,
    requestId: release.requestId, owner: boundOwner, endpoint, binding, membership: release.membership };
  const verify = async () => {
    if (await evidence(ctx, () => authority.compatibleHosts()) !== true) held("unavailable", ctx.step);
    if (!await activeOwner(ctx, authority, release.requester)) held("permission-denied", ctx.step);
    if (!first) return;
    if (await endedMembership(ctx, authority, row, prior.revision) !== release.membership) held("permission-denied", ctx.step);
    const assertion = await scope(ctx, endpoint);
    if (assertion.state !== "value" || !sameBinding(assertion.row.binding, binding) || assertion.row.claimReference !== row.claimReference)
      held("name-claim-required", ctx.step);
  };
  await verify();
  if (request && await write(ctx, "auth", request.key, enc.encode(JSON.stringify(request.row)), { create: true }, verify) === "moved") return "moved";
  await evidence(ctx, () => authority.appendAudit(audit));
  return write(ctx, "auth", serviceNameKey(endpoint), enc.encode(JSON.stringify(row)), { revision: prior.revision, preimage: prior.bytes }, verify);
}

export async function releaseServiceName(ctx: Ctx, authority: ServiceNameReleaseAuthority, req: ReleaseRequest, operationId: string): Promise<Arms | { state: "released"; binding: ServiceNameBindingRef; revision: number }> {
  const { endpoint, owner: boundOwner } = req.input;
  const requester = req.granter.kind === "owner" && req.granter.delegate === undefined ? req.granter.owner : undefined;
  if (!requester || !inContext(ctx, endpoint, req.input) || !await activeOwner(ctx, authority, requester)) return denied("permission-denied");
  const requestDigest = contractDigest(req);
  const key = serviceNameReleaseRequestKey(operationId);
  for (let n = 0; n < S2A_MAX_REDECIDE; n++) {
    const found = await name(ctx, endpoint);
    if (found.state !== "value") return denied("not-found");
    const row = found.row;
    if (row.owner !== boundOwner || row.requestId === req.requestId) return denied("conflict");
    const request = await readReleaseRequest(ctx, key);
    if (request.state === "value" && (!inContext(ctx, endpoint, request.row) || request.row.owner !== boundOwner ||
        request.row.binding.requestId !== row.requestId || request.row.release.requestId !== req.requestId ||
        request.row.release.requestDigest !== requestDigest || request.row.release.requester !== requester)) return denied("conflict");
    const assertion = await scope(ctx, endpoint);
    const first = !("state" in row);
    const binding = first ? nameBindingRef(row, found.revision) : assertion.state === "value" ? assertion.row.binding : undefined;
    if (!binding || assertion.state !== "value" || !sameBinding(assertion.row.binding, binding) ||
        binding.requestId !== row.requestId || assertion.row.claimReference !== row.claimReference ||
        (!first && binding.revision >= found.revision)) return denied("name-claim-required");
    if (request.state === "value" && !sameBinding(request.row.binding, binding)) return denied("conflict");
    const intended = (release: NameRelease): ReleaseRequestRow => ({ v: 1, kind: "service-name-release-request", accountPublicKey: ctx.h.accountPublicKey,
      space: ctx.h.space, endpoint, owner: boundOwner, binding, release, expected: found.revision, terminal: false });
    if (!("state" in row)) {
      const membership = await endedMembership(ctx, authority, row, found.revision);
      if (membership === undefined) return denied("permission-denied");
      const release = request.state === "value" ? request.row.release : { requester, requestId: req.requestId, requestDigest, at: Date.now(), membership };
      if (request.state === "value" && (request.row.expected !== found.revision || request.row.terminal || release.membership !== membership)) return denied("conflict");
      await writeRelease(ctx, authority, { ...row, state: "releasing", release }, binding, found, true,
        request.state === "absent" ? { key, row: intended(release) } : undefined);
      continue;
    }
    const same = row.release.requestId === req.requestId && row.release.requestDigest === requestDigest && row.release.requester === requester;
    if (row.state === "released") {
      if (!same || request.state !== "value" || !sameRelease(request.row.release, row.release)) return denied("conflict");
      if (await finishReleasedRequest(ctx, key, { ...found, row }, binding, request) === "moved") continue;
      return { state: "released", binding, revision: found.revision };
    }
    if (!same) {
      if (row.release.requestId === req.requestId || row.release.requester === requester) return denied("conflict");
      const release = request.state === "value" ? request.row.release : { ...row.release, requester, requestId: req.requestId, requestDigest, at: Date.now() };
      if (request.state === "value" && (request.row.expected !== found.revision || request.row.terminal || release.membership !== row.release.membership)) return denied("conflict");
      await writeRelease(ctx, authority, { ...row, release }, binding, found, false, request.state === "absent" ? { key, row: intended(release) } : undefined);
      continue;
    }
    if (request.state !== "value" || request.row.terminal || !sameRelease(request.row.release, row.release)) return held("unavailable", ctx.step);
    const proof = await evidence(ctx, () => authority.retireAndClose({ accountPublicKey: ctx.h.accountPublicKey, space: ctx.h.space, endpoint, owner: owner(boundOwner), binding }));
    if (proof?.credentialsRetired !== true || proof.allBrokersClosed !== true || proof.requestsTerminalAndFenced !== true)
      return held("unavailable", ctx.step, "the old binding has not been proved closed");
    await writeRelease(ctx, authority, { ...row, state: "released" }, binding, found, false);
  }
  return held("contention", ctx.step);
}
