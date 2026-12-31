import { base64url } from "./base64url.js";
import { canonicalJson, isContractDigest } from "./canonical-json.js";
import { contractDigest } from "./canonical.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { assertCommandToken, assertLifecycleToken, endpointToken, type IssuedCaller } from "./endpoint-subjects.js";
import type { SchemaBundle } from "./schema-profile.js";

export const CHECKED_ENDPOINT_INGRESS = Object.freeze({ endpoint: "checked-endpoint", command: "live-call" } as const);
export const CHECKED_ENDPOINT_LIFETIME_MS = 30_000;
export const CHECKED_ENDPOINT_CLOCK_MS = 5_000;
export const CHECKED_ENDPOINT_RETENTION_MS = CHECKED_ENDPOINT_LIFETIME_MS + CHECKED_ENDPOINT_CLOCK_MS;

export interface CheckedEndpointSelector {
  endpoint: string;
  instanceId: string;
}

export interface CheckedEndpointTarget extends CheckedEndpointSelector {
  registrationRevision: number;
  processEpoch: number;
  command: string;
}

export type CheckedEndpointRequest = {
  v: 1;
  id: string;
  deadline: number;
} & ({ op: "describe"; target: CheckedEndpointSelector } | {
  op: "invoke";
  target: CheckedEndpointTarget;
  inputDigest: string;
  outputDigest: string;
  args: Record<string, unknown> | null;
});

export type CheckedEndpointInvoke = Extract<CheckedEndpointRequest, { op: "invoke" }>;

export interface CheckedEndpointCaller {
  space: string;
  account: string;
  caller: IssuedCaller;
  credentialId: string;
  serverId: string;
  cid: number;
}

export interface CheckedEndpointDescription extends CheckedEndpointSelector {
  owner: string;
  registrationRevision: number;
  processEpoch: number;
  commands: CheckedEndpointCommand[];
}

export interface CheckedEndpointCommand {
  command: string;
  capability: string;
  inputDigest: string;
  outputDigest: string;
  input: SchemaBundle;
  output: SchemaBundle;
}

export interface CheckedEndpointHandoff {
  caller: CheckedEndpointCaller;
  request: CheckedEndpointInvoke;
  receiver: string;
}

export type CheckedEndpointAdvertised = Pick<CheckedEndpointCommand, "command" | "inputDigest" | "outputDigest">;

export function checkedHandoffDigest({ caller, receiver, request }: CheckedEndpointHandoff): string {
  const { args, ...envelope } = request;
  return contractDigest([caller, receiver, envelope, contractDigest(args)]);
}

export const checkedEndpointUnavailable = () => new EpEnvelopeError("unavailable", "Checked endpoint ingress is unavailable. Try again later.", undefined, "not-executed");

const requestIdPattern = /^([1-9][0-9]{0,15})_([A-Za-z0-9_-]{32})$/;

export function newCheckedEndpointId(now: number): string {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("a checked request requires a valid issue time");
  return `${now}_${base64url(globalThis.crypto.getRandomValues(new Uint8Array(24)))}`;
}

export function checkedEndpointIssuedAt(id: string): number {
  const parsed = requestIdPattern.exec(id);
  const issuedAt = Number(parsed?.[1]);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > Number.MAX_SAFE_INTEGER - CHECKED_ENDPOINT_RETENTION_MS) throw malformed();
  return issuedAt;
}

export function assertCheckedEndpointTime(request: Pick<CheckedEndpointRequest, "id" | "deadline">, now: number): void {
  const issuedAt = checkedEndpointIssuedAt(request.id);
  if (!Number.isSafeInteger(request.deadline) || request.deadline <= issuedAt || request.deadline > issuedAt + CHECKED_ENDPOINT_LIFETIME_MS ||
      issuedAt > now + CHECKED_ENDPOINT_CLOCK_MS) throw malformed();
  if (!Number.isSafeInteger(now) || now >= request.deadline || now >= issuedAt + CHECKED_ENDPOINT_RETENTION_MS)
    throw new EpEnvelopeError("deadline-exceeded", "The checked request expired.", undefined, "not-executed");
}

const malformed = () => new EpEnvelopeError("bad-request", "Invalid checked endpoint request.", undefined, "not-executed");

function record(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function exact(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function parseCheckedEndpointAdvertisement(raw: unknown): CheckedEndpointAdvertised[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 64) throw malformed();
  const entries = raw.map(entry => {
    if (!record(entry) || !exact(entry, ["command", "inputDigest", "outputDigest"]) || typeof entry.command !== "string" ||
      entry.command === "describe" || !isContractDigest(entry.inputDigest) || !isContractDigest(entry.outputDigest)) throw malformed();
    return { command: assertCommandToken(entry.command), inputDigest: entry.inputDigest, outputDigest: entry.outputDigest };
  });
  if (new Set(entries.map(entry => entry.command)).size !== entries.length) throw malformed();
  return entries;
}

export function parseCheckedEndpointRequest(raw: unknown): CheckedEndpointRequest {
  if (!record(raw) || raw.v !== 1 || typeof raw.id !== "string" || typeof raw.deadline !== "number" || !record(raw.target)) throw malformed();
  const { endpoint, instanceId, registrationRevision, processEpoch, command } = raw.target;
  if (typeof endpoint !== "string" || typeof instanceId !== "string") throw malformed();
  const { id, deadline } = raw;
  try { endpointToken(endpoint); assertLifecycleToken(instanceId, "instanceId"); checkedEndpointIssuedAt(id); }
  catch { throw malformed(); }
  const fields = ["v", "id", "deadline", "op", "target"];
  if (raw.op === "describe" && exact(raw, fields) && exact(raw.target, ["endpoint", "instanceId"]))
    return { v: 1, id, deadline, op: "describe", target: { endpoint, instanceId } };
  if (raw.op !== "invoke" || !exact(raw, [...fields, "inputDigest", "outputDigest", "args"]) ||
      !exact(raw.target, ["endpoint", "instanceId", "registrationRevision", "processEpoch", "command"]) ||
      typeof registrationRevision !== "number" || !Number.isSafeInteger(registrationRevision) || registrationRevision <= 0 ||
      typeof processEpoch !== "number" || !Number.isSafeInteger(processEpoch) || processEpoch < 0 || typeof command !== "string" ||
      command === "describe" || !isContractDigest(raw.inputDigest) || !isContractDigest(raw.outputDigest) || (raw.args !== null && !record(raw.args))) throw malformed();
  try { assertCommandToken(command); canonicalJson(raw.args); } catch { throw malformed(); }
  return { v: 1, id, deadline, op: "invoke", target: { endpoint, instanceId, registrationRevision, processEpoch, command },
    inputDigest: raw.inputDigest, outputDigest: raw.outputDigest, args: raw.args };
}

export function checkedOutcomeUnknown(id: string): EpEnvelopeError {
  return new EpEnvelopeError("unavailable", `The call may have run. Do not send it again yourself. No outcome lookup is available on this path; keep request ID ${id} for diagnosis.`, undefined, "unknown");
}
