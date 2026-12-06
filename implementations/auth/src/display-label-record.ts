import { assertValidChannel, callerRailTokens, isConcreteChannel, isIssuedCaller, type EpCaller } from "@cotal-ai/core";

export const DISPLAY_LABEL_KIND = "channel-display-labels";
export const DISPLAY_LABEL_LIMIT = 64;

export type DisplayLabelEdit = { kind: "add" | "remove" | "set"; tag: string };
export type DisplayLabelTarget = { kind: string; channel?: string };

type AuditPrincipal = { kind: "endpoint-caller"; owner: string; actor: string; uid: string; generation?: string };
export type DisplayLabelRecord = {
  kind: typeof DISPLAY_LABEL_KIND;
  v: 1;
  space: string;
  channel: string;
  version: number;
  labels: string[];
  audit: { operation: DisplayLabelEdit["kind"]; tag: string; principal: AuditPrincipal };
};

export function displayLabelChannel(target: DisplayLabelTarget): string | undefined {
  if (typeof target.channel !== "string") return undefined;
  try { return isConcreteChannel(assertValidChannel(target.channel)) ? target.channel : undefined; }
  catch { return undefined; }
}

export function validDisplayLabel(label: unknown): label is string {
  return typeof label === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?$/.test(label);
}

export function nextLabels(labels: string[], edit: DisplayLabelEdit): string[] {
  const { kind, tag } = edit;
  if (kind === "remove") return labels.filter(label => label !== tag);
  if (kind === "add") return labels.includes(tag) ? labels : [...labels, tag].sort();
  const prefix = tag.slice(0, tag.indexOf(":") + 1);
  return [...labels.filter(label => !label.startsWith(prefix)), tag].sort();
}

export function displayLabelCaller(caller: EpCaller): AuditPrincipal {
  if (typeof caller.uid !== "string" || ("generation" in caller && !isIssuedCaller(caller)))
    throw new Error("display labels: invalid endpoint caller");
  callerRailTokens(caller);
  const { owner, actor, uid } = caller;
  return { kind: "endpoint-caller", owner, actor, uid, ...(isIssuedCaller(caller) ? { generation: caller.generation } : {}) };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validAudit(value: unknown, labels: string[]): boolean {
  const audit = object(value);
  if (!audit || Object.keys(audit).length !== 3 || !validDisplayLabel(audit.tag)) return false;
  const { operation, tag } = audit;
  if (operation === "remove") {
    if (labels.includes(tag)) return false;
  } else if (operation === "set") {
    if (!tag.includes(":") || !labels.includes(tag) || nextLabels(labels, { kind: operation, tag }).length !== labels.length) return false;
  } else if (operation !== "add" || !labels.includes(tag)) {
    return false;
  }
  const p = object(audit.principal);
  if (!p || p.kind !== "endpoint-caller" || typeof p.owner !== "string" || typeof p.actor !== "string" || typeof p.uid !== "string") return false;
  const { owner, actor, uid, generation } = p;
  const issued = Object.hasOwn(p, "generation");
  if (Object.keys(p).length !== (issued ? 5 : 4) || (issued && typeof generation !== "string")) return false;
  try { callerRailTokens({ owner, actor, uid, ...(typeof generation === "string" ? { generation } : {}) }); return true; }
  catch { return false; }
}

export function decodeDisplayLabelRecord(value: unknown, space: string, channel: string): DisplayLabelRecord | "foreign-record-kind" | "invalid-label-record" {
  const record = object(value);
  if (!record) return "invalid-label-record";
  if (typeof record.kind === "string" && record.kind !== DISPLAY_LABEL_KIND) return "foreign-record-kind";
  const { kind, v, version, labels } = record;
  if (kind !== DISPLAY_LABEL_KIND || v !== 1 || Object.keys(record).length !== 7 || record.space !== space || record.channel !== channel ||
    typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(labels) ||
    labels.length > DISPLAY_LABEL_LIMIT || !labels.every(validDisplayLabel) ||
    !labels.every((label, index) => index === 0 || labels[index - 1] < label) || !validAudit(record.audit, labels)) return "invalid-label-record";
  return record as DisplayLabelRecord;
}
