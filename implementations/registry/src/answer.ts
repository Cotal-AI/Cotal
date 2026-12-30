/**
 * The registry's `endpoints` answer (SPEC 13.20), over an injected read seam so the logic is the
 * same whichever process hosts it. On an authed mesh the caller's generation comes from the
 * broker-authenticated subject, its recorded ceiling from a disclosure read of the issued evidence,
 * and each registered endpoint's commands from its digest-verified root cluster document. Endpoints
 * the ceiling covers no command of are left out before anything is returned. A failed read reaches
 * the caller as a fixed message; its detail goes to the registry's log.
 */
import { randomBytes } from "node:crypto";
import {
  assertBoundedOwner,
  assertLifecycleToken,
  assertNonce,
  canonicalJson,
  CoverageLimitError,
  EpEnvelopeError,
  EP_UNBOUND_CALLER_AUTHORITY,
  epjSubject,
  epRequestSubject,
  isIssuedCaller,
  issuedPermitsSubject,
  mintLifecycleUid,
  projectCommandCoverage,
  REGISTRY_PAGE_LIMIT,
  REGISTRY_RESERVED_ENDPOINTS,
  type ClusterCommand,
  type CoverageParam,
  type CoveredForm,
  type EpAuthzMode,
  type EpCaller,
  type EpServeContext,
  type EpTarget,
  type IssuedAuthorityRef,
  type IssuedEvidence,
  type IssuedSubjectPermission,
  type RegistryCommand,
  type RegistryEndpointRow,
  type RegistryEndpointsInput,
  type RegistryEndpointsOutput,
  type RegistryInstance,
  type RegistryNameBindings,
} from "@cotal-ai/core";
import { readDeclarations } from "./declarations.js";

export { answerResolve, type ResolveAnswerOptions, type ResolveReads, type TrustedView } from "./resolve.js";

/** What the answer reads. Every method reads live state; nothing is cached across requests here
 *  except what the seam itself caches by an immutable key (a contract artifact by its digest). */
export interface RegistryReads {
  /** The recorded ceiling of a live generation (`IssuedStore.observe`); throws when it is not one. */
  observe(ref: IssuedAuthorityRef): Promise<IssuedEvidence>;
  /** Every registered `(endpoint, instanceId)`, from the records store's key list. */
  instances(): Promise<{ endpoint: string; instanceId: string }[]>;
  /** The instance's registered cluster closure digests, or `undefined` when its record is gone. */
  clusterDigests(endpoint: string, instanceId: string): Promise<string[] | undefined>;
  /** The instance's recorded serving state, or `null` when it has none. */
  state(endpoint: string, instanceId: string): Promise<string | null>;
  /** A contract artifact's JSON value by digest, or `undefined` when the store has none. Throws
   *  {@link ContractInvalidError} when the store holds bytes for the digest that do not verify. */
  artifact(digest: string): Promise<unknown>;
}

export interface RegistryAnswerOptions {
  space: string;
  /** `open`: no permission system, every registered endpoint is callable. */
  mode: "authed" | "open";
  reads: RegistryReads;
  /** Required when the host can release names. It is the same trusted view used for resolve. */
  nameBindings?: RegistryNameBindings;
  releaseSupported?: boolean;
  /** Where a failed read's detail goes. The caller is told only that the read failed. */
  log: (line: string) => void;
}

async function boundListingInstances(opts: RegistryAnswerOptions, endpoint: string, instanceIds: readonly string[]): Promise<string[]> {
  const view = opts.nameBindings;
  if (!view || REGISTRY_RESERVED_ENDPOINTS.some((name) => name === endpoint)) return [...instanceIds];
  const binding = await view.binding(endpoint);
  if (!binding || binding.endpoint !== endpoint || !Number.isSafeInteger(binding.revision) || binding.revision! < 1 ||
      typeof binding.requestId !== "string" || !/^[0-9a-f]{32}$/.test(binding.requestId)) return [];
  const current: string[] = [];
  for (const id of instanceIds) {
    const [gate, spec] = await Promise.all([view.gate(endpoint, id), view.service(endpoint, id)]);
    if (gate && spec && gate.row.nameAuthorityRevision === binding.revision && gate.row.registrationRevision === spec.revision) current.push(id);
  }
  return current;
}

/** The most bytes one page is built to. The serve layer also caps it at the connection's ceiling. */
export const REGISTRY_PAGE_BYTES = 512 * 1024;

/** One distinct declaration of a command, with the instances that declare it. */
type Declared = { command: ClusterCommand; instances: string[] };

type ProjectedCommand = { command: RegistryCommand; declaredBy: string[]; coveredBy: Set<string>; classWide: boolean };

function coveredLiterals(form: CoveredForm): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [param, values] of Object.entries(form.literals)) {
    const key = param as CoverageParam;
    out[param] = (values ?? []).filter((v) => form.covered.some((c) => c[key] === "*" || c[key] === v));
  }
  return out;
}

function coveredByForm(form: CoveredForm, instanceId: string): boolean {
  if (form.route !== "inst") return true;
  const named = form.literals.instanceId?.includes(instanceId) ?? false;
  return form.covered.some((c) => c.instanceId === "*" || (named ? c.instanceId === instanceId : c.instanceId === null));
}

type ProbeParam = "targetOwner" | "targetActor" | "targetUid" | "nonce";

const PROBE_PARAMS_OF_MODE: Record<EpAuthzMode, readonly ProbeParam[]> = {
  self: [],
  owner: ["targetOwner"],
  any: ["targetOwner"],
  child: ["targetOwner"],
  ledger: ["targetOwner"],
  handle: ["targetOwner", "targetActor", "targetUid"],
  exact: ["targetOwner", "targetActor", "targetUid"],
};

function validProbeParam(param: ProbeParam, value: string): boolean {
  try {
    if (param === "nonce") assertNonce(value);
    else if (param === "targetUid") assertLifecycleToken(value, "target lifecycleUid");
    else assertBoundedOwner(value, param);
    return true;
  } catch {
    return false;
  }
}

function freshProbeParam(param: ProbeParam, avoid: ReadonlySet<string>): string {
  for (;;) {
    const v = param === "nonce"
      ? randomBytes(16).toString("base64url")
      : param === "targetUid"
        ? mintLifecycleUid()
        : `zcov${randomBytes(8).toString("hex")}`;
    if (!avoid.has(v)) return v;
  }
}

function probeTarget(mode: EpAuthzMode, values: Record<ProbeParam, string>): EpTarget {
  if (mode === "self") return { mode };
  if (mode === "handle" || mode === "exact")
    return { mode, tOwner: values.targetOwner, tActor: values.targetActor, tUid: values.targetUid };
  return { mode, tOwner: values.targetOwner };
}

function formPermitted(
  publish: IssuedSubjectPermission,
  candidates: readonly string[][],
  avoid: ReadonlySet<string>,
  params: readonly ProbeParam[],
  build: (values: Record<ProbeParam, string>) => string,
): boolean {
  const probe = {} as Record<ProbeParam, string>;
  for (const p of params) probe[p] = freshProbeParam(p, new Set([...avoid, ...Object.values(probe)]));
  const probeTokens = build(probe).split(".");
  const positions = params.map((p) => ({ p, at: probeTokens.indexOf(probe[p]) }));
  for (const t of candidates) {
    const values = {} as Record<ProbeParam, string>;
    for (const { p, at } of positions) {
      const literal = at >= 0 && t.length > at ? t[at] : undefined;
      values[p] = literal !== undefined && literal !== "*" && literal !== ">" && validProbeParam(p, literal)
        ? literal
        : probe[p];
    }
    if (issuedPermitsSubject(publish, build(values))) return true;
  }
  return false;
}

function unprojectedCoverage(
  space: string,
  publish: IssuedSubjectPermission,
  endpoint: string,
  command: ClusterCommand,
  caller: { owner: string; actor: string; uid: string },
  generation: string,
  instanceIds: readonly string[],
): { classWide: boolean; instances: string[] } {
  if (publish.allow.mode === "none") return { classWide: false, instances: [] };
  const candidates: string[][] = publish.allow.mode === "all" ? [[]] : publish.allow.patterns.map((p) => p.split("."));
  const avoid = new Set<string>([...publish.deny.flatMap((p) => p.split(".")), ...candidates.flat()]);
  const modes: (EpAuthzMode | undefined)[] = command.targeted ? [...(command.modes ?? [])] : [undefined];
  const callers: EpCaller[] = [caller, { ...caller, generation } as EpCaller];
  for (const mode of modes) {
    const targetParams = mode === undefined ? [] : PROBE_PARAMS_OF_MODE[mode];
    for (const c of callers) {
      for (const route of ["one", "all"] as const) {
        if (formPermitted(publish, candidates, avoid, [...targetParams, "nonce"], (v) => epRequestSubject(space, {
          route: { mode: route }, endpoint, command: command.name, ...(mode !== undefined ? { target: probeTarget(mode, v) } : {}), caller: c, nonce: v.nonce,
        }))) return { classWide: true, instances: [...instanceIds] };
      }
    }
    if (command.class === "journal" && formPermitted(publish, candidates, avoid, targetParams, (v) => epjSubject(space, {
      endpoint, command: command.name, ...(mode !== undefined ? { target: probeTarget(mode, v) } : {}), caller,
    }))) return { classWide: true, instances: [...instanceIds] };
  }
  const covered: string[] = [];
  for (const instanceId of instanceIds) {
    let hit = false;
    for (const mode of modes) {
      const targetParams = mode === undefined ? [] : PROBE_PARAMS_OF_MODE[mode];
      for (const c of callers) {
        if (formPermitted(publish, candidates, avoid, [...targetParams, "nonce"], (v) => epRequestSubject(space, {
          route: { mode: "inst", instanceId }, endpoint, command: command.name, ...(mode !== undefined ? { target: probeTarget(mode, v) } : {}), caller: c, nonce: v.nonce,
        }))) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
    if (hit) covered.push(instanceId);
  }
  return { classWide: false, instances: covered };
}

/** `undefined` when the instance's record is gone (deregistered between the key list and the read). */
async function declarations(reads: RegistryReads, endpoint: string, instanceId: string): Promise<{ commands: ClusterCommand[]; artifacts: RegistryInstance["artifacts"] } | undefined> {
  const digests = await reads.clusterDigests(endpoint, instanceId);
  if (digests === undefined) return undefined;
  return readDeclarations((digest) => reads.artifact(digest), digests, 1);
}

async function endpointRow(
  opts: RegistryAnswerOptions,
  endpoint: string,
  instanceIds: string[],
  ceiling: { evidence: IssuedEvidence; generation: string } | undefined,
  caller: { owner: string; actor: string; uid: string },
): Promise<RegistryEndpointRow | undefined> {
  const instances: RegistryInstance[] = [];
  // Keyed by name and by what coverage reads: instances may declare one name differently.
  const declared = new Map<string, Declared>();
  for (const instanceId of instanceIds) {
    const found = await declarations(opts.reads, endpoint, instanceId);
    if (found === undefined) continue;
    instances.push({ instanceId, state: await opts.reads.state(endpoint, instanceId), artifacts: found.artifacts });
    for (const command of found.commands) {
      const key = canonicalJson([command.name, command.class, command.targeted, [...(command.modes ?? [])].sort()]);
      const seen = declared.get(key);
      if (seen) seen.instances.push(instanceId);
      else declared.set(key, { command, instances: [instanceId] });
    }
  }
  const projected: ProjectedCommand[] = [];
  const unprojected = new Set<string>();
  const unprojectedCovered = new Set<string>();
  let unprojectedClassWide = false;
  const ordered = [...declared.values()].sort((a, b) => a.command.name.localeCompare(b.command.name) || a.instances[0]!.localeCompare(b.instances[0]!));
  for (const { command, instances: by } of ordered) {
    const name = command.name;
    if (ceiling === undefined) {
      projected.push({ command: { name, class: command.class, forms: [] }, declaredBy: by, coveredBy: new Set(by), classWide: true });
      continue;
    }
    try {
      const forms = projectCommandCoverage(opts.space, ceiling.evidence.permissions.publish, {
        endpoint, command, caller, generation: ceiling.generation, instances: by,
      });
      if (forms.length > 0) {
        const cmdClassWide = forms.some((f) => f.route !== "inst");
        const cmdCovered = new Set(by.filter((id) => forms.some((f) => coveredByForm(f, id))));
        projected.push({
          command: {
            name,
            class: command.class,
            forms: forms.map((f) => ({ ...f, literals: coveredLiterals(f), covered: f.covered.map((c) => ({ ...c }) as Record<string, string | null>) })),
          },
          declaredBy: by,
          coveredBy: cmdCovered,
          classWide: cmdClassWide,
        });
      }
    } catch (e) {
      if (!(e instanceof CoverageLimitError)) throw e;
      if (e.covered) {
        unprojected.add(name);
        const cov = unprojectedCoverage(opts.space, ceiling.evidence.permissions.publish, endpoint, command, caller, ceiling.generation, by);
        if (cov.classWide) unprojectedClassWide = true;
        for (const id of cov.instances) unprojectedCovered.add(id);
      }
    }
  }
  if (instances.length === 0) return undefined;
  // An unprojected command's forms are not listed, whichever of its declarations went past the limit.
  const listed = projected.filter((p) => !unprojected.has(p.command.name));
  if (ceiling !== undefined && listed.length === 0 && unprojected.size === 0) return undefined;
  // Class-wide routes (one, all, epj) address the endpoint as a class and disclose every registered instance of it.
  const classWide = ceiling === undefined || unprojectedClassWide || listed.some((p) => p.classWide);
  const coveredInstances = new Set(unprojectedCovered);
  for (const p of listed) for (const id of p.coveredBy) coveredInstances.add(id);
  const visibleInstances = classWide ? instances : instances.filter((i) => coveredInstances.has(i.instanceId));
  if (visibleInstances.length === 0) return undefined;
  const visibleIds = new Set(visibleInstances.map((i) => i.instanceId));
  const commands: RegistryCommand[] = listed.map(({ command, declaredBy, coveredBy, classWide: cmdClassWide }) => {
    const cmdInstances = cmdClassWide
      ? declaredBy.filter((id) => visibleIds.has(id))
      : declaredBy.filter((id) => coveredBy.has(id) && visibleIds.has(id));
    return cmdInstances.length < visibleInstances.length ? { ...command, instances: cmdInstances } : command;
  });
  return { endpoint, instances: visibleInstances, commands, ...(unprojected.size ? { unprojected: [...unprojected].sort() } : {}) };
}

const detail = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Answer one `endpoints` request. A legacy-rail request on an authed mesh carries no generation
 * and is refused, as a command requiring issued caller authority refuses it (SPEC 13.15).
 */
export async function answerEndpoints(opts: RegistryAnswerOptions, ctx: Pick<EpServeContext, "subject" | "replyFits">, input: RegistryEndpointsInput): Promise<RegistryEndpointsOutput> {
  const caller = ctx.subject.caller;
  const triple = { owner: caller.owner, actor: caller.actor, uid: caller.uid };
  let ceiling: { evidence: IssuedEvidence; generation: string } | undefined;
  if (opts.mode === "authed") {
    if (!isIssuedCaller(caller))
      throw new EpEnvelopeError("permission-denied", "the endpoints listing rides the versioned rail under a listing or issued generation; this credential has no listing binding (SPEC 13.15)",
        [{ kind: EP_UNBOUND_CALLER_AUTHORITY, owner: caller.owner, actor: caller.actor, uid: caller.uid }]);
    try {
      ceiling = { evidence: await opts.reads.observe({ space: opts.space, ...triple, generation: caller.generation }), generation: caller.generation };
    } catch (e) {
      opts.log(`registry: the ceiling read failed: ${detail(e)}`);
      if (e instanceof EpEnvelopeError && e.code === "permission-denied")
        throw new EpEnvelopeError("permission-denied", "this connection's listing generation is not live; a new credential gets a fresh one");
      throw new EpEnvelopeError("unavailable", "the registry could not read this connection's recorded ceiling");
    }
  }
  const recordsFailed = (e: unknown): never => {
    opts.log(`registry: a records read failed: ${detail(e)}`);
    throw new EpEnvelopeError("unavailable", "the registry could not read the space's endpoint records; nothing is listed");
  };
  const limit = input.limit ?? REGISTRY_PAGE_LIMIT;
  await opts.nameBindings?.check().catch(recordsFailed);
  const byEndpoint = new Map<string, string[]>();
  for (const { endpoint, instanceId } of await opts.reads.instances().catch(recordsFailed)) byEndpoint.set(endpoint, [...(byEndpoint.get(endpoint) ?? []), instanceId]);
  const names = [...byEndpoint.keys()].filter((name) => input.after === undefined || name > input.after).sort();
  const source = opts.mode === "authed" ? "recorded-ceiling" as const : "no-permission-system" as const;
  const rows: RegistryEndpointRow[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (rows.length === limit) return { rows, next: rows[rows.length - 1]!.endpoint, source };
    const ids = await boundListingInstances(opts, name, byEndpoint.get(name)!.sort()).catch(recordsFailed);
    if (ids.length === 0) continue;
    const row = await endpointRow(opts, name, ids, ceiling, triple).catch(recordsFailed);
    if (row === undefined) continue;
    const page = { rows: [...rows, row], next: name, source };
    if (ctx.replyFits !== undefined && !ctx.replyFits(page, REGISTRY_PAGE_BYTES)) {
      if (rows.length === 0) throw new EpEnvelopeError("resource-exhausted", `the row for ${name} does not fit in one reply`);
      return { rows, next: rows[rows.length - 1]!.endpoint, source };
    }
    rows.push(row);
  }
  return { rows, source };
}
