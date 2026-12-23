import { canonicalJson, assertLifecycleToken } from "@cotal-ai/core";
import type { OpenPolicyRecord } from "./policy-change-document.js";

export type PolicyRunStep = "revoke" | "evict" | "consumer" | "purge" | "complete";
export type PolicyLifecycleRun = {
  readonly v: 1;
  readonly lifecycle: string;
  readonly ids: readonly string[];
  readonly readSteps: boolean;
  readonly step: PolicyRunStep;
  readonly ackAt: number | null;
  readonly missed: readonly string[];
};

/** `missed` names the obligations whose own target this acknowledgement came after. Each counts from its own commit, so one acknowledgement can be late for one and in time for another. */
export type PolicyRunProgress = { readonly step: PolicyRunStep; readonly ackAt: number | null; readonly missed: readonly string[] };
export type PolicyRunAdvance = { readonly status: "next"; readonly run: PolicyLifecycleRun } | { readonly status: "restart" | "unchanged" };

const ORDER: readonly PolicyRunStep[] = ["revoke", "evict", "consumer", "purge", "complete"];
const OBLIGATION = /^[0-9a-f]{32}\.[1-9][0-9]*$/;
const fail = (what: string): never => { throw new Error(`policy-run: ${what}`); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function lifecycle(value: unknown): string {
  if (typeof value !== "string") return fail("lifecycle is malformed");
  try { return assertLifecycleToken(value); }
  catch (cause) { throw new Error("policy-run: lifecycle is malformed", { cause }); }
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !OBLIGATION.test(item))) return fail("ids are malformed");
  const sorted = [...value].sort();
  if (new Set(sorted).size !== sorted.length || canonicalJson(sorted) !== canonicalJson(value)) return fail("ids are distinct and sorted");
  return sorted;
}

function step(value: unknown): PolicyRunStep {
  const found = ORDER.find(candidate => candidate === value);
  return found ?? fail("step is malformed");
}

export function parsePolicyLifecycleRun(value: unknown): PolicyLifecycleRun {
  if (!object(value)) return fail("run is malformed");
  const row = value, keys = Object.keys(row), required = ["v", "lifecycle", "ids", "readSteps", "step", "ackAt", "missed"];
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key)) || row.v !== 1 || typeof row.readSteps !== "boolean") return fail("run fields are malformed");
  const runIds = ids(row.ids), missed = ids(row.missed);
  if (runIds.length === 0) return fail("a run has ids");
  if (missed.some(id => !runIds.includes(id))) return fail("missed names only run ids");
  const ackAt = row.ackAt === null ? null : typeof row.ackAt === "number" && Number.isSafeInteger(row.ackAt) && row.ackAt > 0 ? row.ackAt : fail("ackAt is malformed");
  const runStep = step(row.step);
  if (ORDER.indexOf(runStep) >= ORDER.indexOf("evict") && ackAt === null) return fail("eviction and later steps have an acknowledgement");
  if (!row.readSteps && (runStep === "consumer" || runStep === "purge")) return fail("a run without read steps skips them");
  return { v: 1, lifecycle: lifecycle(row.lifecycle), ids: runIds, readSteps: row.readSteps, step: runStep, ackAt, missed };
}

export function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function startRun(stored: PolicyLifecycleRun | undefined, record: OpenPolicyRecord): PolicyLifecycleRun {
  const exact = stored === undefined ? undefined : parsePolicyLifecycleRun(stored);
  const uid = lifecycle(record.lifecycle);
  if (exact !== undefined && exact.lifecycle === uid && sameIds(exact.ids, record.ids)) return exact;
  const missed = exact?.missed.filter(id => record.ids.includes(id)) ?? [];
  return { v: 1, lifecycle: uid, ids: [...record.ids], readSteps: record.readSteps, step: "revoke", ackAt: null, missed };
}

function nextStep(current: PolicyRunStep, readSteps: boolean): PolicyRunStep | undefined {
  if (current === "revoke") return "evict";
  if (current === "evict") return readSteps ? "consumer" : "complete";
  if (current === "consumer") return "purge";
  if (current === "purge") return "complete";
  return undefined;
}

export function advanceRun(stored: PolicyLifecycleRun, read: PolicyLifecycleRun, record: OpenPolicyRecord, progress: PolicyRunProgress): PolicyRunAdvance {
  if (!object(progress) || Object.keys(progress).length !== 3 || !Object.hasOwn(progress, "step") || !Object.hasOwn(progress, "ackAt")
    || !Object.hasOwn(progress, "missed") || !Array.isArray(progress.missed)) return { status: "restart" };
  const current = parsePolicyLifecycleRun(stored), observed = parsePolicyLifecycleRun(read), progressStep = step(progress.step);
  if (!isSameRun(current, observed) || !sameIds(observed.ids, record.ids) || observed.readSteps !== record.readSteps) return { status: "restart" };
  const allowed = nextStep(observed.step, observed.readSteps);
  if (progressStep !== observed.step && progressStep !== allowed) return { status: "restart" };
  if (ORDER.indexOf(progressStep) >= ORDER.indexOf("evict") && (progress.ackAt === null || !Number.isSafeInteger(progress.ackAt) || progress.ackAt <= 0)) return { status: "restart" };
  if (progress.missed.length > 0 && (progress.ackAt === null || progress.missed.some(id => !observed.ids.includes(id)))) return { status: "restart" };
  const missed = [...new Set([...observed.missed, ...progress.missed])].sort();
  const run = parsePolicyLifecycleRun({ ...observed, step: progressStep, ackAt: progress.ackAt, missed });
  return isSameRun(run, observed) ? { status: "unchanged" } : { status: "next", run };
}

function isSameRun(left: PolicyLifecycleRun, right: PolicyLifecycleRun): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
