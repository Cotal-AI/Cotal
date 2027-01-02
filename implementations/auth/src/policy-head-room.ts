import { isDerivedOwner, isWellFormedUnicode } from "@cotal-ai/core";
import { changeKey, endKey, intentKey, KEPT_FINISHED_ENDS, MAX_REVISION_DIGITS, ownerKey, POLICY_HEAD_CAPS,
  policyOf, receiptKey, reservationKey, type PolicyChangeEntry, type PolicyHeadState } from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";

const MAX = Number.MAX_SAFE_INTEGER;
const revision = "9".repeat(MAX_REVISION_DIGITS);
const person = `u_${"a".repeat(26)}`;
const agent = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
const attempt = "a".repeat(64);
const document = { token: "a".repeat(32), sha256: "a".repeat(64) };
const keyOf = (n: number) => n.toString(16).padStart(32, "0");
const requestOf = (n: number) => n.toString().padStart(64, "a");
const each = <T>(length: number, entry: (n: number) => readonly [string, T]): Record<string, T> =>
  Object.fromEntries(Array.from({ length }, (_, n) => entry(n)));

const cutReservation = (n: number): Extract<PolicyHeadState["reservations"][string], { kind: "cut" }> => ({ v: 1, kind: "cut", changeId: keyOf(n), attempt,
  receiptKey: receiptKey(agent, requestOf(n)), base: revision, deadline: MAX });

const widestCuts: Omit<PolicyHeadState, "forbidWrite" | "start"> = {
  records: { n: MAX, changeId: keyOf(0), document, forbids: MAX },
  reservations: each(POLICY_HEAD_CAPS.reservations, n => {
    const row = cutReservation(n + POLICY_HEAD_CAPS.cuts);
    return [reservationKey(row.changeId), row];
  }),
  intents: each<PolicyHeadState["intents"][string]>(POLICY_HEAD_CAPS.intents, n => {
    const row = cutReservation(n + POLICY_HEAD_CAPS.cuts + POLICY_HEAD_CAPS.reservations);
    return [intentKey(row.changeId), { ...row, plan: document, rule: document.sha256 }];
  }),
  changes: each<PolicyChangeEntry>(POLICY_HEAD_CAPS.cuts, n => [changeKey(keyOf(n)), { kind: "cut", revision, document, open: false }]),
};

/** Projects the marked head to the serialized size reserved for ends and cuts. */
export function widestPolicyHead(head: RegistrationHead): RegistrationHead {
  const start = head.cut?.start;
  if (!head.cut || !start) return head;
  const cut: PolicyHeadState = { ...widestCuts, start: { ...start, done: true }, forbidWrite: true,
    intents: { ...widestCuts.intents }, changes: { ...widestCuts.changes } };
  const members = { ...head.members };
  const intervals = new Map<string, string>();
  for (const [key, interval] of Object.entries(members)) {
    if (typeof interval !== "string") continue;
    const owner = key.slice(1, -1);
    if (isDerivedOwner(owner) && ownerKey(owner) === key && interval.length > 0 && isWellFormedUnicode(interval)) intervals.set(owner, interval);
    if (Buffer.byteLength(JSON.stringify(interval)) < "null".length) members[key] = null;
  }
  for (const row of [...Object.values(head.cut.reservations), ...Object.values(head.cut.intents)]) {
    if (row.kind !== "end-membership") continue;
    const interval = intervals.get(row.person);
    // A readmission can leave an attempt from a longer interval until its owner or recovery drops it.
    if (interval === undefined || Buffer.byteLength(JSON.stringify(row.interval)) > Buffer.byteLength(JSON.stringify(interval))) intervals.set(row.person, row.interval);
  }
  let nextId = POLICY_HEAD_CAPS.cuts + POLICY_HEAD_CAPS.reservations + POLICY_HEAD_CAPS.intents;
  for (const [person, interval] of intervals) {
    const changeId = keyOf(nextId++);
    cut.intents[intentKey(changeId)] = { v: 1, kind: "end-membership", changeId, attempt, receiptKey: endKey(changeId),
      base: revision, deadline: MAX, person, interval, plan: document };
  }
  let finished = 0;
  const startEntry = head.cut.changes[changeKey(start.changeId)];
  if (startEntry !== undefined) {
    cut.changes[changeKey(keyOf(nextId++))] = { ...startEntry, revision, open: false };
    if (!startEntry.open) finished++;
  } else if (!start.done) {
    const changeId = keyOf(nextId++);
    const intent = { v: 1, kind: "start", changeId, attempt, receiptKey: endKey(changeId), base: revision, deadline: MAX, plan: document } as const;
    const entry = { kind: "start", revision, document, open: false } as const;
    const size = (key: string, value: unknown) => Buffer.byteLength(JSON.stringify({ [key]: value }));
    if (size(intentKey(changeId), intent) >= size(changeKey(changeId), entry)) cut.intents[intentKey(changeId)] = intent;
    else cut.changes[changeKey(changeId)] = entry;
  }
  const ends = Object.values(head.cut.changes).filter(row => row.kind === "end-membership");
  const end: PolicyChangeEntry = { kind: "end-membership", revision, document, open: false, person, later: true };
  for (const row of ends) {
    if (!row.open) finished++;
    cut.changes[changeKey(keyOf(nextId++))] = { ...row, open: false, ...(row.open ? { later: true } : {}) };
  }
  for (let n = finished; n < KEPT_FINISHED_ENDS; n++) cut.changes[changeKey(keyOf(nextId++))] = end;
  const widest = { ...head, members, auditSeq: MAX, cut, policy: { ...policyOf(head), revision } };
  return widest;
}
