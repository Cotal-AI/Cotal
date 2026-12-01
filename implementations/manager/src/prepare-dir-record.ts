/**
 * The durable record of one `prepare-dir` job and the job bucket keys it lives under. A record
 * never holds the caller principal or the source arguments, because a caller may paste a token
 * into an argument.
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { assertIdToken, assertLifecycleToken, contractDigest, isContractDigest, PREPARE_DIR_REASONS, type FolderSourceArgs, type PrepareDirReason } from "@cotal-ai/core";
import { isFolderName } from "./project-folders.js";

interface PrepareDirJobFields {
  v: 1;
  jobId: string;
  /** The Manager instance that runs the job. Each Manager may write only its own key prefix. */
  instanceId: string;
  /** The sha256 hex digest of the caller principal. */
  callerKey: string;
  requestKey: string;
  source: string;
  /** {@link canonicalArgsDigest} of the request's arguments. */
  argsDigest: string;
  parent: string;
  target: string;
  /** Whether `parent/target` existed before the source ran. A folder that existed is never removed. */
  preExisting: boolean;
  createdAt: number;
  /** When the job ends as timed out: 30 minutes after creation. */
  deadlineAt: number;
}

export type PrepareDirCleanup = { outcome: "not-needed" } | { outcome: "removed" } | { outcome: "left"; path: string };

/** A `left` cleanup names a folder the Manager could not remove; it blocks later requests for it. */
export type PrepareDirJobRecord =
  | (PrepareDirJobFields & { state: "running" })
  | (PrepareDirJobFields & { state: "done"; path: string; reused: boolean })
  | (PrepareDirJobFields & { state: "failed"; reason: PrepareDirReason; cleanup: PrepareDirCleanup });

const CALLER_KEY = /^[0-9a-f]{64}$/;

function assertCallerKey(callerKey: string): string {
  if (!CALLER_KEY.test(callerKey)) throw new Error("callerKey is not a sha256 hex digest");
  return callerKey;
}

/** `<instanceId>.<callerKey>.<requestKey>`. A callerKey is never `left`, so a job key never
 *  collides with a {@link prepareDirLeftKey}. */
export function prepareDirJobKey(instanceId: string, callerKey: string, requestKey: string): string {
  return `${assertLifecycleToken(instanceId, "instanceId")}.${assertCallerKey(callerKey)}.${assertIdToken(requestKey, "requestKey")}`;
}

/** `<instanceId>.left.<sha256 hex of path>`: the marker for a folder a failed job left behind. */
export function prepareDirLeftKey(instanceId: string, path: string): string {
  return `${assertLifecycleToken(instanceId, "instanceId")}.left.${createHash("sha256").update(path).digest("hex")}`;
}

/** The digest a job keeps in place of its arguments. Argument order does not change it. */
export function canonicalArgsDigest(args: FolderSourceArgs): string {
  return contractDigest(args);
}

type Field = Exclude<keyof Extract<PrepareDirJobRecord, { state: "done" }> | keyof Extract<PrepareDirJobRecord, { state: "failed" }>, "state">;
type Check = (value: unknown, record: Record<string, unknown>) => boolean;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const closed = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const grammar = (assert: (value: string) => string): Check => (value) => {
  if (typeof value !== "string") return false;
  try {
    assert(value);
    return true;
  } catch {
    return false;
  }
};
const absolute: Check = (value) => typeof value === "string" && isAbsolute(value);
const flag: Check = (value) => typeof value === "boolean";
const time: Check = (value) => Number.isSafeInteger(value) && (value as number) > 0;

const cleanup: Check = (value, record) => {
  const outcome = isRecord(value) ? value.outcome : undefined;
  if (outcome === "not-needed") return closed(value, ["outcome"]);
  if (record.preExisting !== false) return false;
  if (outcome === "removed") return closed(value, ["outcome"]);
  return outcome === "left" && closed(value, ["outcome", "path"]) && absolute(value.path, record);
};

const CHECKS: Record<Field, Check> = {
  v: (value) => value === 1,
  jobId: grammar(assertIdToken),
  instanceId: grammar(assertLifecycleToken),
  callerKey: grammar(assertCallerKey),
  requestKey: grammar(assertIdToken),
  source: grammar(assertIdToken),
  argsDigest: (value) => typeof value === "string" && isContractDigest(value),
  parent: absolute,
  target: (value) => typeof value === "string" && isFolderName(value),
  preExisting: flag,
  createdAt: time,
  deadlineAt: (value, record) => time(value, record) && (value as number) > (record.createdAt as number),
  path: absolute,
  reused: flag,
  reason: (value) => (PREPARE_DIR_REASONS as readonly unknown[]).includes(value),
  cleanup,
};

const COMMON: readonly Field[] = ["v", "jobId", "instanceId", "callerKey", "requestKey", "source", "argsDigest", "parent", "target", "preExisting", "createdAt", "deadlineAt"];
const SHAPES: Record<PrepareDirJobRecord["state"], readonly Field[]> = {
  running: COMMON,
  done: [...COMMON, "path", "reused"],
  failed: [...COMMON, "reason", "cleanup"],
};

/** Read a stored job record. Unknown versions, states and fields, and missing fields, are errors. */
export function parsePrepareDirJobRecord(raw: unknown): PrepareDirJobRecord {
  const refuse = (why: string): never => {
    throw new TypeError(`Expected a closed v1 prepare-dir job record: ${why}.`);
  };
  const state = isRecord(raw) ? raw.state : undefined;
  const shape = state === "running" || state === "done" || state === "failed" ? SHAPES[state] : refuse("unknown state");
  if (!closed(raw, ["state", ...shape])) return refuse("missing or unknown fields");
  const invalid = shape.find((field) => !CHECKS[field](raw[field], raw));
  if (invalid) refuse(`invalid ${invalid}`);
  return raw as unknown as PrepareDirJobRecord;
}
