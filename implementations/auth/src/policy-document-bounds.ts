import { MAX_CHANNEL_LENGTH } from "@cotal-ai/core";
import type { AccessRule } from "./access-evaluator.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { policyDocumentLines } from "./policy-document-lines.js";
import { pieceRowWidth, type PieceRoom } from "./policy-document-pieces.js";
import { policyInputPartRoom } from "./policy-input-document.js";
import { encodePolicyRecord, type LeftCut } from "./policy-records.js";

const id = (n: number) => n.toString(16).padStart(32, "0");
const person = `u_${"a".repeat(26)}`;
const agent = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
const revision = "9".repeat(20);
const largest = Number.MAX_SAFE_INTEGER;
const channel = "a".repeat(MAX_CHANNEL_LENGTH);
const document = { token: id(1), sha256: "f".repeat(64) };

function widestRule(): AccessRule {
  return { v: 1, id: id(1), who: agent, action: "read", which: { kind: "channel", pattern: channel }, effect: "may-not",
    author: { kind: "agent", agentUid: agent.id }, authorOwner: person, reach: "owner", spaceOwnerTags: false, createdAt: largest,
    same: ["a", "b", "c", "d"].map(letter => letter.repeat(64)) };
}

function policyRecordWidth(space: string, incarnation: string, cuts: number) {
  const head: Pick<RegistrationHead, "space" | "cut"> & { incarnation: string } = { space, incarnation,
    cut: { reservations: {}, intents: {}, changes: {}, records: { n: largest - 1, changeId: id(2), document, forbids: largest - 1 } } };
  const rule = widestRule(), caller = agent;
  // A cut commit must add one entry, so it can retire at most the prior 64; a settle retires at most 56.
  const left: LeftCut[] = Array.from({ length: cuts }, (_, index) => ({ changeId: id(index + 2), revision, document }));
  const cut = encodePolicyRecord(head, rule.id, document.token, { left, cut: {
    audit: { v: 1, seq: largest, op: "write", writer: caller, at: largest, before: null, after: rule },
    receipt: { v: 1, caller, requestId: "r".repeat(64), inputDigest: document.sha256, target: agent.id, ruleId: rule.id, revision,
      changed: false, affected: largest, at: largest },
  } });
  const forbid = encodePolicyRecord(head, rule.id, document.token, { forbid: { audit: {
    v: 1, seq: largest, op: "write", writer: "local operator", at: largest, before: null,
    after: { v: 1, id: rule.id, who: { kind: "person", id: person }, action: "read", which: { kind: "channel", id: channel }, effect: "may-not", createdAt: largest },
  } } });
  return Math.max(cut.bytes.byteLength, forbid.bytes.byteLength);
}

export function checkPolicyPieceRoom(room: PieceRoom, space: string, incarnation: string, cuts: number) {
  const rule = widestRule();
  const common = { v: 1 as const, space, incarnation, changeId: rule.id, base: revision };
  const plan = { ...common, kind: "cut" as const, rule, altered: [agent], reach: [agent], unresolved: [] };
  const change = { ...common, kind: "end-membership" as const, inputs: document, revision, at: largest, affected: largest,
    obligations: [{ id: `${rule.id}.${document.token}.${"9".repeat(16)}`, principal: agent, lifecycle: "l".repeat(32),
      replace: false, readSteps: false, from: "resolution" as const, superseded: [`sha256-${document.sha256}`],
      mark: { state: "closed" as const, targetMissed: false, close: document.token, replacement: "refused" as const } }],
    decisions: [{ principal: agent, from: "resolution" as const }], decisionsServed: false, unresolved: [agent],
    keys: [{ person, open: false, swept: false }] };
  const { keys: _keys, ...commonChange } = change;
  const cut = { ...commonChange, kind: "cut" as const, waits: { records: [{ lifecycle: "l".repeat(32), ids: [change.obligations[0]!.id] }],
    unresolved: [{ endId: id(2), principal: agent }] } };
  const widest = Math.max(...[...policyDocumentLines(plan), ...policyDocumentLines(change), ...policyDocumentLines(cut)].map(pieceRowWidth));
  if (room.line < widest || !policyInputPartRoom(room) || room.body < policyRecordWidth(space, incarnation, cuts)) {
    throw new Error("PolicyStoreUnsupported: a policy document line or policy record cannot fit in one message");
  }
}
