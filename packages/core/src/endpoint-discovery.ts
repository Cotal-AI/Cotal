import type { NatsConnection } from "@nats-io/transport-node";
import {
  BrokerDescribeRefusal, DescribeNoResponders, describeEndpoint, type AttributedDescribe, type DescribeOptions, type ResolvedService,
} from "./endpoint-caller.js";
import { EpEnvelopeError, EP_UNANSWERED, type EpErrorCode } from "./endpoint-error.js";
import { epRequestSubject, isIssuedCaller, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller, resolveRegistryEndpoint } from "./registry-client.js";
import { issuedPermitsPattern, type IssuedSubjectPermission } from "./issued-authority.js";
import { epRequestGrantRows } from "./endpoint-grants.js";
import { REGISTRY_ENDPOINT, REGISTRY_RESOLVE_GRANT, REGISTRY_RESERVED_ENDPOINTS, type RegistryForm, type RegistryResolveDeclaration, type RegistryResolveHiddenRow, type RegistryResolveOutput } from "./registry-contract.js";
import { coversProjectedCall, projectedCallValues, projectedTargetPositions } from "./registry-call-coverage.js";
import { subjectTarget, type EpVerbTarget } from "./endpoint-call.js";
import type { RegistryRowCall, RegistryRead, BoundRow } from "./registry-row-call.js";

type PrepareRowCall = (row: BoundRow, read: RegistryRead) => Promise<RegistryRowCall>;

export interface EndpointDiscoveryOptions extends DescribeOptions {
  /** Presented credential coordinates for a listing generation on a legacy service rail. */
  listing?: { connId: string; exp: number };
  /** Native publish permissions of the authenticated credential on this connection. */
  presentedPublish?: IssuedSubjectPermission;
  commands?: readonly string[];
  optionalCommands?: readonly string[];
  /** Select a covered instance for this command and target when resolving for an invocation. */
  invocation?: { command: string; target?: EpVerbTarget };
}

export interface EndpointDiscovery extends AttributedDescribe {
  pinnedInstanceId?: string;
  /** The registry's callable declarations for a caller without `see`. */
  declarations?: RegistryResolveDeclaration[];
  /** Forms for the instance-bound invocation path, present only for a visible registry row. */
  projectedCalls?: Map<string, RegistryForm[]>;
}

export interface RegistryDiscoverySurface {
  endpoint: string;
  owner: string;
  clusters: string[];
  declarations?: RegistryResolveDeclaration[];
}

function registrySurface(row: RegistryResolveOutput["rows"][number]): RegistryDiscoverySurface {
  if (row.owner === undefined) throw new EpEnvelopeError("internal", "reserved endpoint in registry discovery", undefined, "not-executed");
  const verified = row.instances.filter(item => item.artifacts === "verified");
  const supported = verified.filter(item => item.protocol.v === 1);
  const hidden = row.commands.filter(command => "declarations" in command);
  if (hidden.length > 0) return { endpoint: row.endpoint, owner: row.owner, clusters: [],
    declarations: hidden.flatMap(command => command.declarations.length === 1 ? command.declarations : []) };
  if (supported.length === 0 && verified.length > 0)
    throw new EpEnvelopeError("unsupported-version", "endpoint discovery does not implement any verified instance protocol", undefined, "not-executed");
  const clusters = supported.flatMap(item => "clusterDigests" in item ? item.clusterDigests as string[] : []);
  return { endpoint: row.endpoint, owner: row.owner, clusters: [...new Set(clusters)] };
}

/** Registry discovery has already tried the class describe. Connection and command recovery must
 *  not turn the registry's answer into another class describe. */
export class RegistryDiscoveryError extends EpEnvelopeError {}

function permitsInvocation(space: string, endpoint: string, caller: EpCaller, opts: EndpointDiscoveryOptions,
  instanceId?: string): boolean {
  const { invocation, presentedPublish } = opts;
  if (!invocation || !presentedPublish) return false;
  const { command, target } = invocation;
  let subject: string;
  try {
    subject = epRequestSubject(space, { endpoint, command, caller, target: target && subjectTarget(target),
      route: instanceId === undefined ? { mode: "one" } : { mode: "inst", instanceId }, nonce: "a".repeat(22) });
  } catch (error) {
    throw new RegistryDiscoveryError("bad-request", error instanceof Error ? error.message : String(error), undefined, "not-executed");
  }
  return issuedPermitsPattern(presentedPublish, subject.replace(/[^.]+$/, "*"));
}

export function canReuseInvocation(space: string, caller: EpCaller, service: ResolvedService, opts: EndpointDiscoveryOptions): boolean {
  const { pinnedInstanceId } = service;
  if (pinnedInstanceId === undefined) return true;
  if (!permitsInvocation(space, service.endpoint, caller, opts, pinnedInstanceId)) return false;
  if (!service.projected) return true;
  const invocation = opts.invocation!;
  const target = invocation.target && subjectTarget(invocation.target);
  const rail = isIssuedCaller(caller) ? "ep.v1" : "ep";
  return service.commands.get(invocation.command)?.projectedForms?.some(form => form.rail === rail && form.route === "inst"
    && form.mode === target?.mode && coversProjectedCall(form, projectedCallValues(pinnedInstanceId, target), ["nonce"])) ?? false;
}

function callableDeclarations(
  commands: RegistryResolveHiddenRow["commands"], description: AttributedDescribe,
): RegistryResolveDeclaration[] {
  const advertised = new Set(description.answer.descriptor.clusters.flatMap(cluster => cluster.commands));
  // The hidden row has no declaration-to-instance mapping. Accept a unique declaration only;
  // the invoke still pins its digests and the instance checks them before dispatch.
  return commands.flatMap(({ name, declarations }) =>
    advertised.has(name) && declarations.length === 1 ? declarations : []);
}

function projectedCalls(row: RegistryResolveOutput["rows"][number], caller: EpCaller, instanceId: string, invocation: EndpointDiscoveryOptions["invocation"]): Map<string, RegistryForm[]> {
  const rail = isIssuedCaller(caller) ? "ep.v1" : "ep";
  const calls = new Map<string, RegistryForm[]>();
  for (const command of row.commands) {
    if ("declarations" in command || command.class !== "ephemeral" || (command.instances && !command.instances.includes(instanceId))) continue;
    const forms = command.forms.filter(form => {
      if (form.rail !== rail || form.route !== "inst") return false;
      if (invocation?.command !== command.name)
        return coversProjectedCall(form, { instanceId }, [...projectedTargetPositions(form.mode), "nonce"]);
      const target = invocation.target && subjectTarget(invocation.target);
      return form.mode === target?.mode && coversProjectedCall(form, projectedCallValues(instanceId, target), ["nonce"]);
    });
    if (forms.length) calls.set(command.name, [...(calls.get(command.name) ?? []), ...forms]);
  }
  return calls;
}

async function describeListedInstance(
  nc: NatsConnection, space: string, caller: EpCaller,
  row: RegistryResolveOutput["rows"][number],
  opts: EndpointDiscoveryOptions, remaining: () => number,
  prepareRow?: PrepareRowCall, read?: RegistryRead,
): Promise<EndpointDiscovery | RegistryRowCall> {
  const commands = row.commands.filter(command => "declarations" in command);
  const required = opts.commands?.filter(name => !opts.optionalCommands?.includes(name)) ?? [];
  const missing = commands.length === 0 ? undefined : required.find(name => !commands.some(command => command.name === name));
  if (missing !== undefined)
    throw new EpEnvelopeError("not-found", `command "${missing}" is not in ${row.endpoint}'s callable surface`, undefined, "not-executed");
  let last: EpEnvelopeError | undefined;
  let noMatch: EpEnvelopeError | undefined;
  for (const { instanceId, protocol, artifacts } of row.instances) {
    if (artifacts !== "verified") continue;
    const projected = commands.length === 0 ? projectedCalls(row, caller, instanceId, opts.invocation) : undefined;
    if (prepareRow && opts.invocation && (!permitsInvocation(space, row.endpoint, caller, opts, instanceId)
      || (projected && !projected.has(opts.invocation.command)))) continue;
    if (protocol.v !== 1) {
      last ??= new EpEnvelopeError("unsupported-version", `endpoint discovery does not implement protocol version ${protocol.v}`, undefined, "not-executed");
      continue;
    }
    try {
      const description = await describeEndpoint(nc, space, row.endpoint, caller, {
        instanceId, minEpoch: opts.minEpoch, signal: opts.signal, deadlineMs: remaining(), reportNoResponders: true,
      });
      const { descriptor } = description.answer;
      if (description.responder.instanceId !== instanceId || descriptor.endpoint !== row.endpoint || descriptor.owner !== row.owner)
        throw new EpEnvelopeError("failed-precondition", "the pinned describe did not match the registry resolution", undefined, "not-executed");
      if (descriptor.protocol?.v !== protocol.v)
        throw new EpEnvelopeError("unsupported-version", "the pinned describe protocol does not match the supported registry instance protocol", undefined, "not-executed");
      const declarations = commands.length === 0 ? undefined : callableDeclarations(commands, description);
      const names = declarations?.map(command => command.name)
        ?? descriptor.clusters.flatMap(cluster => cluster.commands).filter(name => projected?.has(name));
      if (!required.every(name => names.includes(name))) {
        noMatch ??= new EpEnvelopeError("not-found", "no described instance has the requested command surface", undefined, "not-executed");
        continue;
      }
      if (declarations === undefined) return { ...description, pinnedInstanceId: instanceId, projectedCalls: projected };
      return {
        answer: { public: false, descriptor: { ...descriptor, clusters: [] } },
        responder: description.responder, pinnedInstanceId: instanceId, declarations,
      };
    } catch (e) {
      if (!(e instanceof BrokerDescribeRefusal || e instanceof DescribeNoResponders)) throw e;
      last = e;
    }
  }
  if (prepareRow && read && row.owner !== undefined) {
    if (!permitsInvocation(space, row.endpoint, caller, opts))
      throw noMatch ?? last ?? new RegistryDiscoveryError("permission-denied", "no permitted route for the registry invocation", undefined, "not-executed");
    return prepareRow(row, read);
  }
  throw noMatch ?? last ?? new EpEnvelopeError("unavailable", "no registered instance can be bound for this resolution", undefined, "not-executed");
}

export function discoverEndpoint(
  nc: NatsConnection, space: string, endpoint: string, caller: EpCaller, opts: EndpointDiscoveryOptions,
  describeRegistry: Parameters<typeof resolveRegistryEndpoint>[1],
): Promise<EndpointDiscovery>;
export function discoverEndpoint(
  nc: NatsConnection, space: string, endpoint: string, caller: EpCaller, opts: EndpointDiscoveryOptions,
  describeRegistry: Parameters<typeof resolveRegistryEndpoint>[1], discoveryOnly: true,
): Promise<EndpointDiscovery | RegistryDiscoverySurface>;
export function discoverEndpoint(
  nc: NatsConnection, space: string, endpoint: string, caller: EpCaller, opts: EndpointDiscoveryOptions,
  describeRegistry: Parameters<typeof resolveRegistryEndpoint>[1], prepareRow: PrepareRowCall,
): Promise<EndpointDiscovery | RegistryRowCall>;
export async function discoverEndpoint(
  nc: NatsConnection, space: string, endpoint: string, caller: EpCaller, opts: EndpointDiscoveryOptions,
  describeRegistry: Parameters<typeof resolveRegistryEndpoint>[1], mode?: true | PrepareRowCall,
): Promise<EndpointDiscovery | RegistryDiscoverySurface | RegistryRowCall> {
  const deadline = performance.now() + (opts.deadlineMs ?? 10_000);
  const remaining = () => {
    opts.signal?.throwIfAborted();
    const left = Math.floor(deadline - performance.now());
    if (left <= 0) throw new EpEnvelopeError("deadline-exceeded", "the endpoint resolution deadline elapsed", undefined, "not-executed");
    return left;
  };
  try {
    const description = await describeEndpoint(nc, space, endpoint, caller, opts);
    return { ...description, ...(opts.instanceId !== undefined ? { pinnedInstanceId: opts.instanceId } : {}) };
  } catch (refusal) {
    if (!(refusal instanceof BrokerDescribeRefusal) || refusal.code !== "permission-denied" || refusal.outcome !== "not-executed" || opts.presentedPublish === undefined
      || opts.instanceId !== undefined || opts.classInstanceId !== undefined || REGISTRY_RESERVED_ENDPOINTS.some(name => name === endpoint)) throw refusal;
    const listing = isIssuedCaller(caller) ? caller : opts.listing && await registryListingCaller(nc, space, caller, opts.listing, Math.min(3000, remaining()));
    if (listing === undefined) throw refusal;
    const [resolveRow] = epRequestGrantRows(space, REGISTRY_RESOLVE_GRANT, listing);
    if (!resolveRow || !issuedPermitsPattern(opts.presentedPublish, resolveRow)) throw refusal;
    try {
      const read: RegistryRead = (deadlineMs, signal, answeredBy) => resolveRegistryEndpoint(space, describeRegistry,
        { nc, caller: listing }, { endpoint, ...(answeredBy === undefined ? {} : { answeredBy }) }, { deadlineMs, signal });
      const result = await read(remaining(), opts.signal);
      if (result.reply.reply.ok === false) {
        const { code, message, details, outcome } = result.reply.reply.error;
        // The reply parser already checked the wire code, including extension codes.
        throw new RegistryDiscoveryError(code as EpErrorCode, message, details, typeof mode === "function" ? "not-executed" : outcome);
      }
      if (result.resolution === undefined)
        throw new EpEnvelopeError("internal", "a successful registry resolve did not return a row", undefined, "not-executed");
      if (mode === true) return registrySurface(result.resolution.rows[0]);
      return await describeListedInstance(nc, space, caller, result.resolution.rows[0], opts, remaining, mode, read);
    } catch (e) {
      // Only a broker control frame counts as a closed registry; a host's own unavailable reply
      // and the absence of an endpoint instance have different meanings.
      if (e instanceof RegistryDiscoveryError) throw e;
      if ((e instanceof DescribeNoResponders && e.endpoint === REGISTRY_ENDPOINT)
        || (e instanceof EpEnvelopeError && e.code === "unavailable" && e.outcome === "not-executed"
          && e.details?.some(d => d.kind === EP_UNANSWERED && d.endpoint === REGISTRY_ENDPOINT && d.command === "resolve")))
        throw new RegistryDiscoveryError("unavailable", "resolution not open yet", undefined, "not-executed");
      if (e instanceof EpEnvelopeError)
        throw new RegistryDiscoveryError(e.code, e.message, e.details, typeof mode === "function" ? "not-executed" : e.outcome);
      throw e;
    }
  }
}
