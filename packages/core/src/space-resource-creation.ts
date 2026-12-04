import { DiscardPolicy, RetentionPolicy, StorageType, StoreCompression, type StreamConfig } from "@nats-io/jetstream";
import { defaultBucketOpts, type Kvm } from "@nats-io/kv";
import type { Objm } from "@nats-io/obj";
import { nanos } from "@nats-io/transport-node";

/** The NATS 2.10 stream-config surface Cotal permits in an artifact or restore request. */
export type CanonicalBackupStreamConfig = Pick<
  StreamConfig,
  | "name" | "subjects" | "retention" | "storage" | "max_consumers" | "max_msgs" | "max_bytes" | "max_age"
  | "max_msgs_per_subject" | "max_msg_size" | "discard" | "num_replicas" | "duplicate_window" | "allow_direct"
  | "mirror_direct" | "discard_new_per_subject" | "allow_rollup_hdrs" | "deny_delete" | "deny_purge" | "sealed" | "consumer_limits"
> & {
  no_ack: boolean;
  compression: typeof StoreCompression.None;
};

export const DEFAULT_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
const DEFAULT_DUPLICATE_WINDOW = nanos(DEFAULT_DUPLICATE_WINDOW_MS);

export function baseConfig(name: string, subjects: string[]): CanonicalBackupStreamConfig {
  return {
    name,
    subjects,
    retention: RetentionPolicy.Limits,
    storage: StorageType.File,
    max_consumers: -1,
    max_msgs: -1,
    max_bytes: -1,
    max_age: 0,
    max_msgs_per_subject: -1,
    max_msg_size: -1,
    discard: DiscardPolicy.Old,
    num_replicas: 1,
    no_ack: false,
    duplicate_window: DEFAULT_DUPLICATE_WINDOW,
    compression: StoreCompression.None,
    allow_direct: false,
    mirror_direct: false,
    discard_new_per_subject: false,
    allow_rollup_hdrs: false,
    deny_delete: false,
    deny_purge: false,
    sealed: false,
    consumer_limits: {},
  };
}

const INERT_CONFIG_DEFAULTS: Record<string, unknown> = {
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

/** First-party creation baseline shared by bootstrap and backup definitions. These are desired
 *  native fields, not defaults filled into a broker observation or authorization to create. */
export function spaceStreamCreationBase(name: string, subjects: string[]): CanonicalBackupStreamConfig {
  return baseConfig(name, [...subjects]);
}

export type SpaceResourceDefinition =
  | { kind: "stream"; stream: string; config: Partial<StreamConfig> & { name: string }; verification: "canonical-backup" | "declared-fields" | "contract" }
  | { kind: "kv"; stream: string; bucket: string; createOptions: NonNullable<Parameters<Kvm["create"]>[1]>; hardenAfterCreate?: Partial<StreamConfig>; verification: "native-runtime-check-required" | "records" | "auth" | "sessions" | "issued" | "admission" | "artifact-index" }
  | { kind: "object-store"; stream: string; bucket: string; createOptions: NonNullable<Parameters<Objm["create"]>[1]>; verification: "artifact" };

/** Project only explicit public KV/object option fields used by native bootstrap. No SDK
 *  default, private constructor or unspecified option is expanded into an observed fact. */
export function explicitSpaceResourceFields(resource: SpaceResourceDefinition): { config: Partial<StreamConfig> & { name: string }; unexpanded: string[] } {
  if (resource.kind === "stream") return { config: resource.config, unexpanded: [] };
  const config: Record<string, unknown> = { name: resource.stream, subjects: resource.kind === "kv" ? [`$KV.${resource.bucket}.>`] : [`$O.${resource.bucket}.C.>`, `$O.${resource.bucket}.M.>`] };
  const unexpanded: string[] = [];
  for (const [field, value] of Object.entries(resource.createOptions)) {
    if (value === undefined) continue;
    if (field === "max_bytes" && typeof value === "number" && Number.isFinite(value)) { config.max_bytes = value; continue; }
    if (resource.kind === "kv") {
      if (field === "allow_direct" && typeof value === "boolean") { config.allow_direct = value; continue; }
      if (field === "storage" && (value === "file" || value === "memory")) { config.storage = value; continue; }
      if (field === "history" && typeof value === "number" && Number.isSafeInteger(value) && value > 0) { config.max_msgs_per_subject = value; continue; }
      if (field === "maxValueSize" && typeof value === "number" && Number.isSafeInteger(value)) { config.max_msg_size = value; continue; }
      if (field === "ttl" && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) { config.max_age = nanos(value); continue; }
      if (field === "markerTTL" && typeof value === "number" && Number.isSafeInteger(value) && value > 0) { config.allow_msg_ttl = true; config.subject_delete_marker_ttl = nanos(value); continue; }
    }
    unexpanded.push(field);
  }
  return { config: { ...config, ...(resource.kind === "kv" ? resource.hardenAfterCreate : {}), name: resource.stream } as Partial<StreamConfig> & { name: string }, unexpanded };
}

/** Only public scalar KV input defaults. No constructor, server feature probe or effective
 *  stream-default expansion is performed. Unsupported public defaults fail closed. */
export function nativeKvScalarInputDefaults(): Partial<StreamConfig> {
  const defaults = defaultBucketOpts();
  if (typeof defaults.history !== "number" || !Number.isSafeInteger(defaults.history) || defaults.history <= 0 || typeof defaults.replicas !== "number" || !Number.isSafeInteger(defaults.replicas) || defaults.replicas <= 0 || typeof defaults.maxValueSize !== "number" || !Number.isFinite(defaults.maxValueSize) || typeof defaults.max_bytes !== "number" || !Number.isFinite(defaults.max_bytes) || defaults.storage !== "file" && defaults.storage !== "memory") throw new Error("native KV input defaults do not supply the required supported scalar fields");
  return { max_msgs_per_subject: defaults.history, num_replicas: defaults.replicas, max_msg_size: defaults.maxValueSize, max_bytes: defaults.max_bytes, storage: defaults.storage };
}

/** Desired first-party configuration for one explicit native STREAM.CREATE. Store subjects,
 *  public scalar options and hardening share the bootstrap definitions; hardening is present at
 *  creation, not applied after adopting an existing bucket. This is never a repair/update plan. */
export function spaceResourceCreationConfig(resource: SpaceResourceDefinition): Partial<StreamConfig> & { name: string } {
  const fields = explicitSpaceResourceFields(resource);
  if (fields.unexpanded.length || fields.config.name !== resource.stream || !Array.isArray(fields.config.subjects)) throw new Error("resource creation requires fully mapped native inputs; no unknown option was ignored");
  const base = spaceStreamCreationBase(resource.stream, fields.config.subjects);
  const config = resource.kind === "stream" ? { ...base, ...fields.config }
    : { ...base, discard: DiscardPolicy.New, allow_direct: true, allow_rollup_hdrs: true, ...(resource.kind === "kv" ? nativeKvScalarInputDefaults() : {}), ...fields.config };
  const age = config.max_age, window = config.duplicate_window;
  if (typeof age !== "number" || !Number.isFinite(age) || age < 0 || typeof window !== "number" || !Number.isFinite(window) || window < 0) throw new Error("resource creation requires explicit valid age and duplicate-window fields");
  if (age > 0) config.duplicate_window = Math.min(window, age);
  return config;
}
