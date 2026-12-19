import type { NatsConnection } from "@nats-io/transport-node";
import { epCall, subjectTarget, type EpVerbOp, type EpVerbTarget } from "./endpoint-call.js";
import { marshalCallArgs } from "./endpoint-caller.js";
import type { ClusterCommand } from "./endpoint-cluster.js";
import { canonicalJson } from "./canonical-json.js";
import { EpEnvelopeError, EP_UNBOUND_RESPONDER } from "./endpoint-error.js";
import { isIssuedCaller, type EpCaller } from "./endpoint-subjects.js";
import { coversProjectedCall, projectedCallValues } from "./registry-call-coverage.js";
import type { RegistryForm, RegistryResolveInstance, RegistryResolveOutput } from "./registry-contract.js";
import { resolveRegistryEndpoint } from "./registry-client.js";

export type BoundRow = Exclude<RegistryResolveOutput["rows"][number], { owner?: never }>;
export type RegistryRead = (deadlineMs: number, signal: AbortSignal | undefined, answeredBy?: string) => ReturnType<typeof resolveRegistryEndpoint>;
type ContractLoaders = {
  declarations(digests: string[]): Promise<ClusterCommand[]>;
  contract(declaration: ClusterCommand): Promise<EpVerbOp["contract"]>;
};

export interface RegistryRowCall {
  row: BoundRow;
  declaration: ClusterCommand;
  contract: EpVerbOp["contract"];
  forms?: RegistryForm[];
  read: RegistryRead;
}

function ready(instance: RegistryResolveInstance): boolean {
  return instance.state === "ready" && instance.epoch !== undefined;
}

function matchingOneForms(row: BoundRow, caller: EpCaller, command: string, target?: EpVerbTarget) {
  const rail = isIssuedCaller(caller) ? "ep.v1" : "ep";
  const address = target && subjectTarget(target);
  const values = projectedCallValues(undefined, address);
  return row.commands.flatMap(entry => {
    if ("declarations" in entry || entry.name !== command || entry.class !== "ephemeral") return [];
    const forms = entry.forms.filter(form => form.rail === rail && form.route === "one" && form.mode === address?.mode
      && coversProjectedCall(form, values, ["nonce"]));
    return forms.length ? [{ forms, instances: entry.instances }] : [];
  });
}

async function pickDeclaration(row: BoundRow, command: string, target: EpVerbTarget | undefined, load: ContractLoaders) {
  const hidden = row.commands.find(entry => entry.name === command && "declarations" in entry);
  let declarations: ClusterCommand[];
  if (hidden && "declarations" in hidden) declarations = hidden.declarations;
  else {
    const digests = row.instances.flatMap(instance => "clusterDigests" in instance && instance.artifacts === "verified"
      && instance.protocol.v === 1 ? instance.clusterDigests : []);
    const matching = (await load.declarations([...new Set(digests)]))
      .filter(entry => entry.name === command && entry.authorities === undefined);
    declarations = [...new Map(matching.map(entry => [canonicalJson(entry), entry])).values()];
  }
  const declaration = declarations[0];
  if (declarations.length > 1)
    throw new EpEnvelopeError("contract-mismatch", `"${command}" has distinct registry declarations`, undefined, "not-executed");
  if (declaration?.class !== "ephemeral")
    throw new EpEnvelopeError("not-found", `"${command}" has no ephemeral registry declaration`, undefined, "not-executed");
  if (declaration.targeted !== (target !== undefined) || (target && !declaration.modes?.includes(target.mode)))
    throw new EpEnvelopeError("bad-request", `"${command}" does not admit this target shape`, undefined, "not-executed");
  return declaration;
}

/** Route permission and pinned precedence were already decided by discovery. */
export async function prepareRegistryRowCall(row: BoundRow, caller: EpCaller, command: string, target: EpVerbTarget | undefined,
  load: ContractLoaders, read: RegistryRead): Promise<RegistryRowCall> {
  const unavailable = () => new EpEnvelopeError("unavailable", "no ready registry instance with an epoch is reached", undefined, "not-executed");
  if (!row.instances.some(ready)) throw unavailable();
  const visible = !row.commands.some(entry => "declarations" in entry);
  const matching = visible ? matchingOneForms(row, caller, command, target) : undefined;
  if (matching?.length === 0 || ("unprojected" in row && row.unprojected?.includes(command)))
    throw new EpEnvelopeError("not-found", `"${command}" has no compatible projected class form`, undefined, "not-executed");
  // Decoding the registry's v2 row metadata does not provide a v2 invocation implementation.
  if (row.instances.some(({ state, protocol }) => protocol.v !== 1 && state !== "retired" && state !== "revoked" && state !== "expired"))
    throw new EpEnvelopeError("unsupported-version", "an instance on the class route has an unsupported protocol", undefined, "not-executed");
  const declaration = await pickDeclaration(row, command, target, load);
  const contract = await load.contract(declaration);
  if (matching && !row.instances.some(instance => ready(instance) && matching.some(entry =>
    !entry.instances?.length || entry.instances.includes(instance.instanceId)))) throw unavailable();
  return { row, declaration, contract, forms: matching?.flatMap(entry => entry.forms), read };
}

export function invokeRegistryRow(nc: NatsConnection, space: string, caller: EpCaller, service: RegistryRowCall,
  args: EpVerbOp["args"], opts: Pick<Parameters<typeof epCall>[4], "signal" | "fitArgs"> & { deadlineMs?: number; target?: EpVerbTarget }) {
  const { row: { endpoint }, declaration: { name: command }, contract } = service;
  return epCall(nc, space, { mode: "one" }, {
    endpoint, command, caller, contract, target: opts.target, args: marshalCallArgs(args, contract.input),
  }, {
    ...opts, deadlineMs: opts.deadlineMs ?? 10_000, projectedForms: service.forms, currencyReference: "registry",
    currentEpoch: async (answeredBy, { answeredEpoch, remainingMs }) => {
      try {
        const result = await service.read(remainingMs, opts.signal, answeredBy);
        const row = result.resolution?.rows[0];
        const instance = row?.owner === undefined ? undefined : row.instances.find(item => item.instanceId === answeredBy);
        if (instance?.state === "ready" && instance.protocol.v === 1 && instance.epoch !== undefined) return instance.epoch;
      } catch (error) {
        if (error instanceof EpEnvelopeError && error.code === "deadline-exceeded")
          throw new EpEnvelopeError(error.code, "the registry currency read exceeded the invocation deadline");
      }
      throw new EpEnvelopeError("failed-precondition", `the registry could not verify the answering instance for ${endpoint}.${command}`,
        [{ kind: EP_UNBOUND_RESPONDER, endpoint, command, answeredBy, answeredEpoch, reference: "registry", pinned: false }]);
    },
  });
}
