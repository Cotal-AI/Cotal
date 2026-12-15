/**
 * Shared read-only preflight contract, verdict derivation and stock short-view rendering.
 * Every answer is advisory (`advisory: true`), keeps permission, availability and compatibility
 * separate, never promotes `unknown` or `stale` to `yes`, and never names a person or owner token.
 */

export type PreflightVerdict = "yes" | "no" | "unknown";
export type PreflightPermissionState = "allowed" | "denied" | "unknown";
export type PreflightAvailabilityState = "accepting" | "not-accepting" | "stale" | "unknown";
export type PreflightCompatibilityState = "compatible" | "incompatible" | "unknown";
export type PreflightSource = "live-ledger" | "recorded-ceiling" | "no-permission-system";

export const PREFLIGHT_DEFAULT_LIMIT = 10;
export const PREFLIGHT_MAX_LIMIT = 25;
export const PREFLIGHT_SHORT_MAX_BYTES = 16 * 1024;
export const PREFLIGHT_FULL_MAX_BYTES = 64 * 1024;
export const PREFLIGHT_MAX_ARGS_BYTES = 64 * 1024;
export const PREFLIGHT_SHORT_MAX_LINES = 12;

export interface PreflightGeneration {
  readonly caller: string;
  readonly source: PreflightSource;
  readonly policyRev?: number;
  readonly registrationRev?: number;
}

export interface PreflightTarget {
  readonly endpoint: string;
  readonly instanceId?: string;
  readonly command: string;
  readonly mode?: string;
}

export interface PreflightMissingGrants {
  readonly roles?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly read?: readonly string[];
  readonly post?: readonly string[];
  readonly commands?: readonly string[];
}

export interface PreflightAnswer {
  readonly v: 1;
  readonly advisory: true;
  readonly observedAt: number;
  readonly generation: PreflightGeneration;
  readonly action: string;
  readonly target: PreflightTarget;
  readonly verdict: PreflightVerdict;
  readonly permission: PreflightPermissionState;
  readonly availability: PreflightAvailabilityState;
  readonly compatibility: PreflightCompatibilityState;
  readonly scope: string;
  readonly reason: string;
  readonly nextStep: string;
  readonly missingGrants?: PreflightMissingGrants;
  readonly throttled?: boolean;
}

export interface PreflightShortOverviewInput {
  readonly observedAt: number;
  readonly generation: PreflightGeneration;
  readonly managers: {
    readonly visible: number;
    readonly complete: boolean;
    readonly accepting: readonly string[];
    readonly exceptions: ReadonlyArray<{ readonly id: string; readonly state: string; readonly reason: string }>;
    readonly limits: string;
  };
  readonly endpoints: {
    readonly visible: number;
    readonly complete: boolean;
    readonly items: ReadonlyArray<{ readonly endpoint: string; readonly instances: readonly string[]; readonly summary: string }>;
  };
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly next?: string;
}

/** Closed JSON Schema for a Manager check-only `spawn` preflight reply. */
export const PREFLIGHT_SPAWN_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["v", "advisory", "observedAt", "generation", "action", "target", "verdict", "permission", "availability", "compatibility", "scope", "reason", "nextStep"],
  properties: {
    v: { const: 1 },
    advisory: { const: true },
    observedAt: { type: "integer", minimum: 0 },
    generation: {
      type: "object",
      additionalProperties: false,
      required: ["caller", "source"],
      properties: {
        caller: { type: "string", minLength: 1, maxLength: 128 },
        source: { enum: ["live-ledger", "recorded-ceiling", "no-permission-system"] },
      },
    },
    action: { type: "string", minLength: 1, maxLength: 64 },
    target: {
      type: "object",
      additionalProperties: false,
      required: ["endpoint", "command"],
      properties: {
        endpoint: { type: "string", minLength: 1, maxLength: 128 },
        instanceId: { type: "string", minLength: 1, maxLength: 64 },
        command: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    verdict: { enum: ["yes", "no", "unknown"] },
    permission: { enum: ["allowed", "denied", "unknown"] },
    availability: { enum: ["accepting", "not-accepting", "stale", "unknown"] },
    compatibility: { enum: ["compatible", "incompatible", "unknown"] },
    scope: { type: "string", maxLength: 512 },
    reason: { type: "string", maxLength: 512 },
    nextStep: { type: "string", maxLength: 256 },
    ownerSeats: {
      type: "object",
      additionalProperties: false,
      required: ["used", "cap"],
      properties: { used: { type: "integer", minimum: 0 }, cap: { type: "integer", minimum: 0 } },
    },
  },
} as const;

/** Derive the closed verdict from the three independent facets. `unknown` or `stale` never yields `yes`. */
export function derivePreflightVerdict(facets: {
  permission: PreflightPermissionState;
  availability: PreflightAvailabilityState;
  compatibility: PreflightCompatibilityState;
}): PreflightVerdict {
  const { permission, availability, compatibility } = facets;
  if (permission === "allowed" && availability === "accepting" && compatibility === "compatible") return "yes";
  if (permission === "denied" || availability === "not-accepting" || compatibility === "incompatible") return "no";
  return "unknown";
}

const PERSON_OR_OWNER_TOKEN = /\b(?:u_[a-z2-7]{26}|U[A-Z2-7]{55})\b/;

/** Guard that a preflight `nextStep` or reason names roles/capabilities, never an owner or principal token. */
export function assertRoleOnlyNextStep(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("preflight nextStep must be non-empty");
  if (PERSON_OR_OWNER_TOKEN.test(trimmed))
    throw new Error("preflight nextStep must name a role or capability, never an owner or principal token");
  return trimmed;
}

/** Uniform opaque answer shared by hidden, other-space and nonexistent targets. */
export function preflightNotVisibleAnswer(input: {
  observedAt: number;
  generation: PreflightGeneration;
  action: string;
  target: PreflightTarget;
}): PreflightAnswer {
  return {
    v: 1,
    advisory: true,
    observedAt: input.observedAt,
    generation: input.generation,
    action: input.action,
    target: input.target,
    verdict: "no",
    permission: "denied",
    availability: "unknown",
    compatibility: "unknown",
    scope: "none",
    reason: "target not visible",
    nextStep: "call cotal_preflight({}) to list visible targets",
  };
}

/** Uniform throttled answer returned identically regardless of the requested target. */
export function preflightThrottledAnswer(input: {
  observedAt: number;
  generation: PreflightGeneration;
  action: string;
  target: PreflightTarget;
}): PreflightAnswer {
  return {
    v: 1,
    advisory: true,
    observedAt: input.observedAt,
    generation: input.generation,
    action: input.action,
    target: input.target,
    verdict: "unknown",
    permission: "unknown",
    availability: "unknown",
    compatibility: "unknown",
    scope: "none",
    reason: "preflight rate limit exceeded",
    nextStep: "wait briefly and retry cotal_preflight",
    throttled: true,
  };
}

/** Render one exact preflight answer in the two-line stock text format. */
export function renderPreflightShortAnswer(answer: PreflightAnswer): string {
  const iso = new Date(answer.observedAt).toISOString();
  const targetRef = `${answer.target.endpoint}${answer.target.instanceId ? `/${answer.target.instanceId}` : ""}:${answer.target.command}`;
  const nextStep = assertRoleOnlyNextStep(answer.nextStep);
  return [
    `${answer.verdict} (perm=${answer.permission}, avail=${answer.availability}, compat=${answer.compatibility}) · ${answer.action} ${targetRef} · at ${iso} · gen ${answer.generation.caller}/${answer.generation.source}`,
    `scope: ${answer.scope} · reason: ${answer.reason} · next: ${nextStep}`,
  ].join("\n");
}

/** Render the grouped default short overview, capped at 12 lines with an explicit incomplete mark when truncated. */
export function renderPreflightShortOverview(overview: PreflightShortOverviewInput): string {
  const iso = new Date(overview.observedAt).toISOString();
  const rev = overview.generation.policyRev !== undefined ? ` (rev ${overview.generation.policyRev})` : "";
  const mgrStatus = overview.managers.complete ? "complete" : "incomplete";
  const epStatus = overview.endpoints.complete ? "complete" : "incomplete";
  const lines: string[] = [
    `preflight v1 · advisory · at ${iso} · gen ${overview.generation.caller}/${overview.generation.source}${rev}`,
    `managers (${overview.managers.visible} visible, ${mgrStatus}):`,
  ];
  if (overview.managers.accepting.length) {
    const shown = overview.managers.accepting.slice(0, 6).join(", ");
    const more = overview.managers.accepting.length > 6 ? `, +${overview.managers.accepting.length - 6} more` : "";
    lines.push(`  spawn, run-start: yes on ${overview.managers.accepting.length} accepting (${shown}${more}; pass instance=<id>)`);
  }
  if (overview.managers.exceptions.length) {
    const ex = overview.managers.exceptions.slice(0, 3).map((e) => `${e.id} no (${e.state}: ${e.reason})`).join(", ");
    lines.push(`  exceptions: ${ex}`);
  }
  if (overview.managers.limits.trim()) lines.push(`  limits: ${assertRoleOnlyNextStep(overview.managers.limits)}`);
  lines.push(`endpoints (${overview.endpoints.visible} visible, ${epStatus}):`);
  const footer = overview.truncated || !overview.complete
    ? `incomplete: pass after=${JSON.stringify(overview.next ?? "")} for next page`
    : 'drill-down: cotal_preflight({ action, target, args? }) for exact check; detail="full", after, limit for pages';
  const epBudget = Math.max(0, PREFLIGHT_SHORT_MAX_LINES - lines.length - 1);
  for (const item of overview.endpoints.items.slice(0, epBudget)) {
    const ids = item.instances.slice(0, 3).join(", ");
    lines.push(`  ${item.endpoint} (${ids}): ${item.summary}`);
  }
  lines.push(footer);
  return lines.slice(0, PREFLIGHT_SHORT_MAX_LINES).join("\n");
}
