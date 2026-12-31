import { baseConfig } from "./space-resource-creation.js";

export const INERT_CONFIG_DEFAULTS: Record<string, unknown> = {
  description: "",
  template_owner: "",
  first_seq: 0,
  placement: null,
  mirror: null,
  sources: [],
  subject_transform: null,
  republish: null,
  metadata: {},
  allow_msg_ttl: false,
  subject_delete_marker_ttl: 0,
  allow_msg_schedules: false,
  allow_atomic: false,
  allow_batched: false,
  allow_msg_counter: false,
  persist_mode: "",
};

/** Existing first-party baseline values for read-only comparison outside declared fields.
 *  These are not inferred SDK defaults, missing-field normalization or provisioning authority.
 *  Return fresh nested values so an inspection cannot mutate the backup validator's policy. */
export function streamReadPolicyBaseline(name: string, subjects: string[]) {
  return { ...baseConfig(name, [...subjects]), ...structuredClone(INERT_CONFIG_DEFAULTS) };
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, normalize(item)]),
    );
  }
  return value;
}

/** Compare a native stream read with first-party configuration, rejecting unknown active fields.
 * This validates observations only; it creates or repairs no stream. */
export function validateStreamReadConfig(
  stream: string,
  actual: Readonly<Record<string, unknown>>,
  expected: Readonly<Record<string, unknown>>,
): void {
  const known = new Set([...Object.keys(expected), ...Object.keys(INERT_CONFIG_DEFAULTS)]);
  const unknown = Object.keys(actual).filter((key) => !known.has(key));
  if (unknown.length) throw new Error(`${stream} config has unsupported fields: ${unknown.sort().join(", ")}`);

  const comparable: Record<string, unknown> = {};
  for (const [key, expectedValue] of Object.entries(expected))
    comparable[key] = actual[key] === undefined ? expectedValue : actual[key];
  for (const [key, expectedValue] of Object.entries(INERT_CONFIG_DEFAULTS)) {
    const actualValue = actual[key];
    comparable[key] = actualValue === undefined || actualValue === null ? expectedValue : actualValue;
  }
  // Newer servers annotate a request-level floor in their reserved metadata namespace. It is
  // server-owned protocol bookkeeping, not caller configuration; no other metadata is canonical.
  if (
    comparable.metadata &&
    typeof comparable.metadata === "object" &&
    !Array.isArray(comparable.metadata) &&
    Object.entries(comparable.metadata as Record<string, unknown>)
      .every(([key, value]) => key.startsWith("_nats.") && typeof value === "string")
  ) comparable.metadata = {};
  const target: Record<string, unknown> = { ...INERT_CONFIG_DEFAULTS, ...expected };
  if (JSON.stringify(normalize(comparable)) !== JSON.stringify(normalize(target))) {
    const drift = Object.keys(target).filter(
      (key) => JSON.stringify(normalize(comparable[key])) !== JSON.stringify(normalize(target[key])),
    );
    throw new Error(`${stream} config is not canonical: ${drift.map((key) => `${key}=${JSON.stringify(comparable[key])}`).join(", ")}`);
  }
}
