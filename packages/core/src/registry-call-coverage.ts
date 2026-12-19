import type { RegistryForm } from "./registry-contract.js";
import type { EpTarget } from "./endpoint-subjects.js";
import { EpEnvelopeError } from "./endpoint-error.js";

export class ProjectedCallRefusal extends EpEnvelopeError {
  constructor() {
    super("permission-denied", "the request is outside the registry's projected call forms", undefined, "not-executed");
  }
}

/** Match one combination as a tuple. Missing coordinates are never wildcards. */
export function coversProjectedCall(form: RegistryForm, values: Record<string, string>, pending: readonly string[] = []): boolean {
  return form.covered.some(combination =>
    Object.keys(combination).length === Object.keys(values).length + pending.length
    && pending.every(key => Object.hasOwn(combination, key))
    && Object.entries(values).every(([key, value]) => {
      const covered = combination[key];
      return covered === "*" || covered === value || (covered === null && !form.literals[key]?.includes(value));
    }));
}

export function projectedCallValues(instanceId: string | undefined, target?: EpTarget): Record<string, string> {
  const values: Record<string, string> = instanceId === undefined ? {} : { instanceId };
  if (target && "tOwner" in target) values.targetOwner = target.tOwner;
  if (target && "tActor" in target) values.targetActor = target.tActor;
  if (target && "tUid" in target) values.targetUid = target.tUid;
  return values;
}

export function projectedTargetPositions(mode: string | undefined): string[] {
  if (mode === undefined || mode === "self") return [];
  return mode === "exact" || mode === "handle" ? ["targetOwner", "targetActor", "targetUid"] : ["targetOwner"];
}
