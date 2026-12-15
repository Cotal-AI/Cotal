/**
 * Manager-side read-only check-only `spawn` preflight evaluation and revision guard.
 * Runs zero launches, zero goals, zero slot reservations, zero `beginLifecycle` calls and
 * zero model turns; aligns refusal wording to strict subsets of real `spawn` refusals while
 * keeping foreign load, global slot limits, host paths, owner tokens and private personas opaque.
 */
import {
  derivePreflightVerdict,
  preflightNotVisibleAnswer,
  type ClusterDocument,
  type PreflightAnswer,
  type PreflightAvailabilityState,
  type PreflightCompatibilityState,
  type PreflightGeneration,
  type PreflightPermissionState,
} from "@cotal-ai/core";

export const MANAGER_CHECK_ONLY_MIN_REVISION = 66;

const EXECUTION_NONE_REFUSAL =
  "execution: none forbids seat launch, workflow hosting, model inspection and caller-driven writes on this control instance; select the participant Manager with an instance-pinned manager-caller view";

export interface PreflightSpawnEvaluationInput {
  observedAt: number;
  generation: PreflightGeneration;
  managerInstanceId: string;
  callerOwner: string;
  callerHasSpawn?: boolean;
  managerVisible?: boolean;
  execution: "runtime" | "none";
  maintenance: "active" | "draining" | "preserving" | "preserved";
  resumeRequired: boolean;
  stopping: boolean;
  serviceAdmissionHeld?: boolean;
  maxAgents: number;
  usedSlots: number;
  ownerSeats: number;
  ownerSeatCap: number;
  sharedManager: boolean;
  persona: {
    name: string;
    visibility: "shared" | "own" | "foreign-private" | "missing";
    role?: string;
    roleAllowed?: boolean;
    connectorReady: boolean;
    runtimeReady: boolean;
    modelAllowed: boolean;
    cwdOk: boolean;
  };
  counters?: {
    lifecycles: number;
    goals: number;
    reservations?: number;
    processes?: number;
    capacityChanges: number;
    modelTurns: number;
  };
}

export interface ManagerPreflightSpawnResult extends PreflightAnswer {
  readonly ownerSeats?: { readonly used: number; readonly cap: number };
}

export interface PreflightSpawnCheckOnlyGuardInput {
  observedAt: number;
  generation: PreflightGeneration;
  managerInstanceId: string;
  clusterDocument: Pick<ClusterDocument, "revision" | "commands">;
  spawnInputSchema?: { properties?: Record<string, unknown> };
  sendSpawn: () => ManagerPreflightSpawnResult;
}

/** Refuse sending `checkOnly` to a Manager predating revision 66 or lacking the schema member. */
export function preflightSpawnCheckOnlyGuard(input: PreflightSpawnCheckOnlyGuardInput): ManagerPreflightSpawnResult {
  const schemaMissingMember = input.spawnInputSchema?.properties !== undefined
    && !Object.prototype.hasOwnProperty.call(input.spawnInputSchema.properties, "checkOnly");
  if (input.clusterDocument.revision < MANAGER_CHECK_ONLY_MIN_REVISION || schemaMissingMember) {
    return {
      v: 1,
      advisory: true,
      observedAt: input.observedAt,
      generation: input.generation,
      action: "manager.spawn",
      target: { endpoint: "manager", instanceId: input.managerInstanceId, command: "spawn" },
      verdict: "unknown",
      permission: "unknown",
      availability: "unknown",
      compatibility: "unknown",
      scope: `instance=${input.managerInstanceId}`,
      reason: "manager predates check-only spawn preflight",
      nextStep: "upgrade manager to revision 66 or newer for check-only spawn preflight",
    };
  }
  return input.sendSpawn();
}

function availabilityCheck(input: PreflightSpawnEvaluationInput): { state: PreflightAvailabilityState; reason: string; nextStep: string } {
  if (input.execution === "none")
    return { state: "not-accepting", reason: EXECUTION_NONE_REFUSAL, nextStep: "select a participant Manager that executes seats" };
  if (input.stopping)
    return { state: "not-accepting", reason: "manager is stopping; new lifecycle/control work is fenced", nextStep: "select another accepting Manager" };
  if (input.serviceAdmissionHeld)
    return { state: "not-accepting", reason: "background service controls are in progress; new lifecycle work is fenced", nextStep: "wait briefly and retry cotal_preflight" };
  if (input.resumeRequired)
    return { state: "not-accepting", reason: "manager is waiting for resume; ordinary lifecycle/control work is fenced", nextStep: "select another accepting Manager or wait for resume" };
  if (input.maintenance !== "active")
    return { state: "not-accepting", reason: `manager is in ${input.maintenance} mode; new lifecycle/control work is fenced`, nextStep: "select another accepting Manager" };
  if (input.ownerSeatCap > 0 && input.ownerSeats >= input.ownerSeatCap) {
    const plural = input.ownerSeatCap === 1 ? "" : "s";
    return {
      state: "not-accepting",
      reason: `manager ${input.managerInstanceId} admits per owner at most ${input.ownerSeatCap} seat${plural}; stop one seat or request a higher seat cap`,
      nextStep: "stop an existing seat or request a higher seat cap",
    };
  }
  if (input.usedSlots >= input.maxAgents)
    return { state: "not-accepting", reason: "at capacity", nextStep: "select another accepting Manager or wait for capacity" };
  return { state: "accepting", reason: "", nextStep: "" };
}

function compatibilityCheck(input: PreflightSpawnEvaluationInput): { state: PreflightCompatibilityState; reason: string; nextStep: string } {
  if (!input.persona.connectorReady)
    return { state: "incompatible", reason: "connector unavailable", nextStep: "choose an available connector on this Manager" };
  if (!input.persona.runtimeReady)
    return { state: "incompatible", reason: "runtime unavailable", nextStep: "choose an available runtime on this Manager" };
  if (!input.persona.modelAllowed)
    return { state: "incompatible", reason: "model policy denied", nextStep: "choose a model allowed by policy" };
  if (!input.persona.cwdOk)
    return { state: "incompatible", reason: "spawn: cwd does not resolve on this host; the seat was not launched", nextStep: "choose a valid working directory on this Manager" };
  return { state: "compatible", reason: "", nextStep: "" };
}

/** Pure read-only evaluation of Manager-local spawn availability, permission and compatibility. */
export function evaluatePreflightSpawn(input: PreflightSpawnEvaluationInput): ManagerPreflightSpawnResult {
  const target = { endpoint: "manager", instanceId: input.managerInstanceId, command: "spawn" };
  if (input.managerVisible === false || input.persona.visibility === "foreign-private" || input.persona.visibility === "missing") {
    return preflightNotVisibleAnswer({
      observedAt: input.observedAt,
      generation: input.generation,
      action: "manager.spawn",
      target,
    });
  }
  if (input.callerHasSpawn === false) {
    return {
      v: 1,
      advisory: true,
      observedAt: input.observedAt,
      generation: input.generation,
      action: "manager.spawn",
      target,
      verdict: "no",
      permission: "denied",
      availability: "unknown",
      compatibility: "unknown",
      scope: `instance=${input.managerInstanceId}`,
      reason: "missing spawn capability",
      nextStep: "request spawn capability",
    };
  }

  let permission: PreflightPermissionState = "allowed";
  let permReason = "";
  let permNext = "";
  if (input.persona.role && input.persona.roleAllowed === false) {
    permission = "denied";
    permReason = `role "${input.persona.role}" beyond scope`;
    permNext = `spawn without role "${input.persona.role}" or request role:${input.persona.role}`;
  }

  const avail = availabilityCheck(input);
  const compat = compatibilityCheck(input);
  const verdict = derivePreflightVerdict({ permission, availability: avail.state, compatibility: compat.state });
  const reason = permReason || avail.reason || compat.reason || "accepting";
  const nextStep = permNext || avail.nextStep || compat.nextStep || `call spawn with instance=${input.managerInstanceId}`;

  return {
    v: 1,
    advisory: true,
    observedAt: input.observedAt,
    generation: input.generation,
    action: "manager.spawn",
    target,
    verdict,
    permission,
    availability: avail.state,
    compatibility: compat.state,
    scope: `instance=${input.managerInstanceId}`,
    reason,
    nextStep,
    ...(!input.sharedManager && input.ownerSeatCap > 0 ? { ownerSeats: { used: input.ownerSeats, cap: input.ownerSeatCap } } : {}),
  };
}
