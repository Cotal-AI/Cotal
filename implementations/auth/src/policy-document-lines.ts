import type { AccessRule } from "./access-evaluator.js";
import type { PolicyChangeDocument, PolicyPlanDocument } from "./policy-change-document.js";
import type { PieceRow } from "./policy-document-pieces.js";

type Document = PolicyPlanDocument | PolicyChangeDocument;
const line = (kind: string, value: unknown): PieceRow => ({ kind, value });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (): never => { throw new Error("policy document lines are unreadable"); };

function* ruleLines(rule: AccessRule): Generator<PieceRow> {
  const { same, action, which, ...head } = rule;
  const { tags, ...whichFields } = "tags" in which ? which : { ...which, tags: undefined };
  if (typeof action === "string") yield line("rule", ruleLineValue({ ...head, action, which: whichFields }));
  else {
    const { call, ...coordinates } = action;
    yield line("rule", ruleLineValue({ ...head, action: coordinates, which: whichFields }));
    for (const command of call) yield line("rule-command", command);
  }
  for (const tag of tags ?? []) yield line("rule-tag", tag);
  for (const component of same ?? []) yield line("rule-same", component);
}

export function* policyDocumentLines(value: Document): Generator<PieceRow> {
  if (!("revision" in value)) {
    const { altered, reach, unresolved, ...plan } = value;
    const { rule, ...head } = "rule" in plan ? plan : { ...plan, rule: undefined };
    yield line("plan", head);
    if (rule) yield* ruleLines(rule);
    for (const row of altered) yield line("altered", row);
    for (const row of reach) yield line("reach", row);
    for (const row of unresolved) yield line("unresolved", row);
    return;
  }
  const { obligations, decisions, unresolved, ...change } = value;
  const { waits, keys, ...head } = "waits" in change ? { ...change, keys: undefined } : { ...change, waits: undefined };
  yield line("change", head);
  for (const { superseded, ...record } of obligations) {
    yield line("obligation", record);
    for (const credential of superseded) yield line("credential", credential);
  }
  for (const row of decisions) yield line("decision", row);
  for (const row of unresolved) yield line("unresolved", row);
  for (const row of keys ?? []) yield line("key", row);
  for (const wait of waits?.records ?? []) for (const id of wait.ids) yield line("wait", { lifecycle: wait.lifecycle, id });
  for (const row of waits?.unresolved ?? []) yield line("wait-unresolved", row);
}

/** A line never contains an array. Endpoint coordinates are separated before encoding. */
function ruleLineValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length !== 2 || value.some(item => typeof item !== "string")) return fail();
    return { endpointName: value[0], endpointOwner: value[1] };
  }
  return object(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ruleLineValue(item)])) : value;
}

function ruleCoordinates(value: unknown): unknown {
  if (Array.isArray(value)) return fail();
  if (!object(value)) return value;
  if (Object.keys(value).length === 2 && typeof value.endpointName === "string" && typeof value.endpointOwner === "string") {
    return [value.endpointName, value.endpointOwner];
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ruleCoordinates(item)]));
}

class Rows {
  private next: IteratorResult<PieceRow>;

  constructor(private readonly rows: Iterator<PieceRow>) { this.next = rows.next(); }

  take(kind: string): PieceRow | undefined {
    if (this.next.done || this.next.value.kind !== kind) return undefined;
    const row = this.next.value;
    this.next = this.rows.next();
    return row;
  }

  *all(kind: string): Generator<unknown> {
    for (let row = this.take(kind); row; row = this.take(kind)) yield row.value;
  }

  done(): void { if (!this.next.done) fail(); }
}

function readRule(rows: Rows) {
  const rule = ruleCoordinates(rows.take("rule")?.value);
  if (!object(rule) || !object(rule.which) || Object.hasOwn(rule, "same") || Object.hasOwn(rule.which, "tags")) return fail();
  const { action, which, ...head } = rule;
  const call = [...rows.all("rule-command")], tags = [...rows.all("rule-tag")], same = [...rows.all("rule-same")];
  if (call.length && (!object(action) || Object.hasOwn(action, "call"))) return fail();
  return { ...head, action: call.length ? { ...action as object, call } : action,
    which: tags.length ? { ...which, tags } : which, ...(same.length ? { same } : {}) };
}

function readPlan(rows: Rows, head: Record<string, unknown>) {
  if (["rule", "altered", "reach", "unresolved"].some(key => Object.hasOwn(head, key))) return fail();
  return { ...head, ...(head.kind === "cut" ? { rule: readRule(rows) } : {}),
    altered: [...rows.all("altered")], reach: [...rows.all("reach")], unresolved: [...rows.all("unresolved")] };
}

function readChange(rows: Rows, head: Record<string, unknown>) {
  if (["obligations", "decisions", "unresolved", "keys", "waits"].some(key => Object.hasOwn(head, key))) return fail();
  const obligations: unknown[] = [];
  for (const record of rows.all("obligation")) {
    if (!object(record) || Object.hasOwn(record, "superseded")) return fail();
    obligations.push({ ...record, superseded: [...rows.all("credential")] });
  }
  const common = { ...head, obligations, decisions: [...rows.all("decision")], unresolved: [...rows.all("unresolved")] };
  if (head.kind !== "cut") return { ...common, keys: [...rows.all("key")] };
  const records = new Map<string, string[]>();
  for (const wait of rows.all("wait")) {
    if (!object(wait) || Object.keys(wait).length !== 2 || typeof wait.lifecycle !== "string" || typeof wait.id !== "string") return fail();
    const ids = records.get(wait.lifecycle);
    if (ids) ids.push(wait.id);
    else records.set(wait.lifecycle, [wait.id]);
  }
  return { ...common, waits: { records: [...records].map(([lifecycle, ids]) => ({ lifecycle, ids })), unresolved: [...rows.all("wait-unresolved")] } };
}

export function readPolicyDocumentLines(lines: Iterator<PieceRow>, asPlan: boolean): unknown {
  const rows = new Rows(lines), header = rows.take(asPlan ? "plan" : "change")?.value;
  if (!object(header)) return fail();
  const value = asPlan ? readPlan(rows, header) : readChange(rows, header);
  rows.done();
  return value;
}
