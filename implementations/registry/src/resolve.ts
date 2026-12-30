import {
  assertBoundedOwner, canonicalJson, EpEnvelopeError, isIssuedCaller, readIssuedSubjectPermission, REGISTRY_RESERVED_ENDPOINTS,
  type ClusterCommand, type EpServeContext, type IssuedAuthorityRef, type IssuedSubjectPermission,
  type RegistryResolveDeclaration, type RegistryResolveHiddenRow, type RegistryResolveInput,
  type RegistryResolveInstance, type RegistryResolveOutput, type RegistryResolveReservedRow, type ServiceStatus,
} from "@cotal-ai/core";
import type { RegistryReads } from "./answer.js";
import { readDeclarations } from "./declarations.js";
import { resolveState, type ResolveGate } from "./resolve-state.js";
import { resolveSubjects } from "./resolve-subjects.js";
import { projectVisible } from "./resolve-visible.js";

type Binding = { endpoint: string; owner: string; revision?: number; requestId?: string };
type ServiceRecord = { clusterDigests: string[]; protocol: RegistryResolveInstance["protocol"]; revision: number };
type Registration = ServiceRecord & Omit<RegistryResolveInstance, "state"> & { commands: ClusterCommand[] };
type Instance = Registration & { state: RegistryResolveInstance["state"] };

export interface TrustedView {
  /** Throw unless the view, policy holder and whole binding store are readable and current. */
  check(): Promise<void>;
  /** Read the deployment's name-to-owner authority. Absence, a stale row or a failed read grants nothing. */
  binding(endpoint: string): Promise<Binding | undefined>;
  see(ref: IssuedAuthorityRef, binding: Binding): Promise<boolean>;
  currentRows(ref: IssuedAuthorityRef, endpoint: string): Promise<IssuedSubjectPermission>;
  /** True only when this caller's admitted grant names an earlier binding of this name. */
  rebound?(ref: IssuedAuthorityRef, binding: Binding): Promise<boolean>;
  /** A validated issuance gate and its broker timestamp. Throw on a read fault. */
  gate(endpoint: string, instanceId: string): Promise<ResolveGate | undefined>;
  /** Whether the cancel-bound operation for this gate's assignment records cancelled-nonterminal. */
  revocationConfirmed(endpoint: string, instanceId: string, assignmentDigest: string): Promise<boolean>;
}

export interface ResolveReads extends Pick<RegistryReads, "observe" | "artifact"> {
  instances(endpoint: string): Promise<string[]>;
  service(endpoint: string, instanceId: string): Promise<ServiceRecord | undefined>;
  status(endpoint: string, instanceId: string): Promise<ServiceStatus | undefined>;
}

export interface ResolveAnswerOptions {
  space: string;
  reads: ResolveReads;
  view: TrustedView;
  log: (line: string) => void;
  now?: () => number;
}

const source = "recorded-ceiling-and-see" as const;
class ResolveRefusal extends EpEnvelopeError {}

const unavailable = () => new ResolveRefusal("unavailable", "the registry could not read the space's endpoint records; nothing is listed");
const notVisible = () => new ResolveRefusal("permission-denied", "not visible");

function failed(opts: ResolveAnswerOptions, at: string, error: unknown): void {
  opts.log(`registry: ${at} failed: ${error instanceof Error ? error.message : String(error)}`);
}

async function disclosure(opts: ResolveAnswerOptions, ref: IssuedAuthorityRef): Promise<IssuedSubjectPermission> {
  try {
    return (await opts.reads.observe(ref)).permissions.publish;
  } catch (error) {
    failed(opts, "the ceiling read", error);
    if (error instanceof EpEnvelopeError && error.code === "permission-denied")
      throw new EpEnvelopeError("permission-denied", "this connection's listing generation is not live; a new credential gets a fresh one");
    throw new EpEnvelopeError("unavailable", "the registry could not read this connection's recorded ceiling");
  }
}

async function lookupBinding(opts: ResolveAnswerOptions, endpoint: string): Promise<Binding> {
  try {
    const binding = await opts.view.binding(endpoint);
    if (binding !== undefined && binding.endpoint === endpoint) {
      assertBoundedOwner(binding.owner, "endpoint owner");
      if (binding.revision !== undefined || binding.requestId !== undefined) {
        if (!Number.isSafeInteger(binding.revision) || binding.revision! < 1 || typeof binding.requestId !== "string" || !/^[0-9a-f]{32}$/.test(binding.requestId))
          throw new Error("the trusted view returned invalid name binding coordinates");
        return { endpoint, owner: binding.owner, revision: binding.revision, requestId: binding.requestId };
      }
      return { endpoint, owner: binding.owner };
    }
  } catch (error) {
    failed(opts, "the endpoint binding read", error);
  }
  throw notVisible();
}

async function registrations(reads: ResolveReads, endpoint: string, current?: (instanceId: string, revision: number) => Promise<boolean>): Promise<Registration[]> {
  const found: Registration[] = [];
  for (const instanceId of [...new Set(await reads.instances(endpoint))].sort()) {
    const service = await reads.service(endpoint, instanceId);
    if (!service) continue; // Withdrawn between enumeration and lookup.
    if (current && !await current(instanceId, service.revision)) continue;
    const { clusterDigests, protocol } = service;
    const declaration = await readDeclarations((digest) => reads.artifact(digest), clusterDigests, protocol.v, true);
    found.push({ instanceId, clusterDigests, protocol: { v: protocol.v }, revision: service.revision, ...declaration });
  }
  return found;
}

async function readStates(opts: ResolveAnswerOptions, endpoint: string, records: Registration[]): Promise<Instance[]> {
  const instances: Instance[] = [];
  for (const record of records) {
    const { instanceId, revision } = record;
    const gate = await opts.view.gate(endpoint, instanceId);
    const state = await resolveState(gate, (opts.now ?? Date.now)(), revision,
      (assignmentDigest) => opts.view.revocationConfirmed(endpoint, instanceId, assignmentDigest),
      () => opts.reads.status(endpoint, instanceId));
    instances.push({ ...record, state });
  }
  return instances;
}

function seeDeniedInstances(instances: Instance[]): RegistryResolveInstance[] {
  return instances.map(({ instanceId, state, artifacts, protocol }) => ({ instanceId, state, artifacts, protocol }));
}

function visibleInstance({ instanceId, state, artifacts, protocol, clusterDigests }: Instance) {
  return { instanceId, state, artifacts, protocol, clusterDigests };
}

async function answerReserved(opts: ResolveAnswerOptions, ref: IssuedAuthorityRef,
  endpoint: RegistryResolveReservedRow["endpoint"], ceiling: IssuedSubjectPermission): Promise<RegistryResolveReservedRow> {
  const records = await registrations(opts.reads, endpoint);
  const { coveredInstances, projection } = projectVisible(ref, endpoint, [ceiling], records, true);
  if (!coveredInstances.size) throw notVisible();
  const instances = [];
  for (const record of records) {
    if (!coveredInstances.has(record.instanceId)) continue;
    const state = (await opts.reads.status(endpoint, record.instanceId))?.state ?? null;
    instances.push(visibleInstance({ ...record, state }));
  }
  return { endpoint, instances, ...projection };
}

function hiddenDeclarations(names: ReadonlySet<string>, instances: Instance[]): RegistryResolveHiddenRow["commands"] {
  type Variant = { base: RegistryResolveDeclaration; hasV1: boolean; effects: Set<"read" | "write"> };
  const variants = new Map<string, Map<string, Variant>>();
  for (const { protocol, commands } of instances) for (const command of commands) {
    if (command.authorities !== undefined || !names.has(command.name)) continue;
    const { effect, ...base } = command;
    const key = canonicalJson(base);
    const byName = variants.get(command.name) ?? new Map<string, Variant>();
    const variant = byName.get(key) ?? { base, hasV1: false, effects: new Set<"read" | "write">() };
    variant.hasV1 ||= protocol.v === 1;
    if (effect !== undefined) variant.effects.add(effect);
    byName.set(key, variant);
    variants.set(command.name, byName);
  }
  return [...names].sort().map((name) => {
    const declarations = [...(variants.get(name)?.values() ?? [])].flatMap(({ base, hasV1, effects }) =>
      hasV1 ? [base] : [...effects].map((effect) => ({ ...base, effect })));
    return { name, declarations: declarations.map((declaration) => [canonicalJson(declaration), declaration] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, declaration]) => declaration) };
  });
}

async function stepThree(opts: ResolveAnswerOptions, endpoint: string, subjects: ReturnType<typeof resolveSubjects>, registered: () => Promise<Registration[]>) {
  const names = new Set([...subjects.literalNames].filter((name) => subjects.permits(name)));
  let records: Registration[] | undefined;
  if (subjects.hasWildcard()) {
    try {
      records = await registered();
    } catch (error) {
      failed(opts, "the callable-name records read", error);
      throw notVisible();
    }
    for (const { commands } of records) for (const { name, authorities } of commands) {
      if (authorities === undefined && !subjects.literalNames.has(name) && subjects.permits(name)) names.add(name);
    }
  }
  if (names.size === 0) throw notVisible();
  return { names, records };
}

async function answerBound(
  opts: ResolveAnswerOptions, ref: IssuedAuthorityRef, binding: Binding, ceiling: IssuedSubjectPermission,
): Promise<RegistryResolveOutput["rows"][number]> {
  const { endpoint, owner } = binding;
  let see: boolean | undefined;
  try {
    const decision = await opts.view.see(ref, binding);
    if (typeof decision !== "boolean") throw new Error("the trusted view did not return a visibility decision");
    see = decision;
  } catch (error) {
    failed(opts, "the see decision read", error);
  }
  if (see !== true && !resolveSubjects(ref, endpoint, [ceiling]).permits()) throw notVisible();
  if (binding.revision !== undefined) {
    let rebound: boolean | undefined;
    try { rebound = await opts.view.rebound?.(ref, binding); }
    catch (error) { failed(opts, "the caller binding read", error); }
    if (rebound === true) throw see === true ? new ResolveRefusal("permission-denied", "name-rebound") : notVisible();
    if (rebound !== false) throw see === true ? unavailable() : notVisible();
  }
  let current: IssuedSubjectPermission;
  try {
    current = readIssuedSubjectPermission(await opts.view.currentRows(ref, endpoint));
  } catch (error) {
    failed(opts, "the current-rows read", error);
    throw see === true ? unavailable() : notVisible();
  }
  const permissions = [ceiling, current] as const;
  const registered = () => registrations(opts.reads, endpoint, binding.revision === undefined ? undefined : async (instanceId, revision) => {
    const gate = await opts.view.gate(endpoint, instanceId);
    return gate !== undefined && gate.row.nameAuthorityRevision === binding.revision && gate.row.registrationRevision === revision;
  });
  if (see === true) {
    const instances = await readStates(opts, endpoint, await registered());
    return { endpoint, owner, instances: instances.map(visibleInstance), ...projectVisible(ref, endpoint, permissions, instances).projection };
  }
  const subjects = resolveSubjects(ref, endpoint, permissions);
  if (!subjects.permits()) throw notVisible();
  const { names, records } = await stepThree(opts, endpoint, subjects, registered);
  if (see === undefined) throw unavailable();
  const instances = await readStates(opts, endpoint, records ?? await registered());
  return { endpoint, owner, instances: seeDeniedInstances(instances), commands: hiddenDeclarations(names, instances) };
}

/** Prepare one resolve body from the authenticated registry request. No server subscribes it yet. */
export async function answerResolve(
  opts: ResolveAnswerOptions, ctx: Pick<EpServeContext, "subject"> & { replyFits: NonNullable<EpServeContext["replyFits"]> }, input: RegistryResolveInput,
): Promise<RegistryResolveOutput> {
  const { caller } = ctx.subject;
  if (!isIssuedCaller(caller))
    throw new EpEnvelopeError("permission-denied", "this connection's listing generation is not live; a new credential gets a fresh one");
  const { owner, actor, uid, generation } = caller;
  const ref = { space: opts.space, owner, actor, uid, generation };
  const ceiling = await disclosure(opts, ref);
  try {
    await opts.view.check();
  } catch (error) {
    failed(opts, "the trusted-view check", error);
    throw unavailable();
  }
  const { endpoint } = input;
  const reserved = REGISTRY_RESERVED_ENDPOINTS.find((name) => name === endpoint);
  try {
    const row = reserved === undefined
      ? await answerBound(opts, ref, await lookupBinding(opts, endpoint), ceiling)
      : await answerReserved(opts, ref, reserved, ceiling);
    const reply: RegistryResolveOutput = { rows: [row], source };
    // The unpaged resolve reply uses the broker's payload limit.
    if (!ctx.replyFits(reply, Number.MAX_SAFE_INTEGER))
      throw new ResolveRefusal("resource-exhausted", "the registry row does not fit in one reply");
    return reply;
  } catch (error) {
    if (error instanceof ResolveRefusal) throw error;
    failed(opts, "the resolve records read", error);
    throw unavailable();
  }
}
