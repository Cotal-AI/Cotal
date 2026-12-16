import { isTagPolicyRevision } from "./channel-tag-input.js";
import type { Registration, RegistrationSnapshot } from "./channel-tag-store.js";
import type { TagSave } from "./channel-tag-save-records.js";

export type RuleIdentity = { id: string; incarnation: string };
type Position = { at: number; predecessor: number; revision: string | null };
type Projected = Position & { phase: "projected"; ceiling: string };
export type StoredTagTerminal = Projected & { kind: "stored"; revision: string } & TagSave;
export type ChannelTagTerminal =
  | (Position & { kind: "stop"; phase: "continuity"; reason: "A" | "K" })
  | (Position & { kind: "stop"; phase: "before-target"; reason: "A" | "K" | "P" })
  | (Position & { kind: "stop"; phase: "failed-target"; reason: "F" })
  | (Projected & { kind: "stop"; reason: "A" | "K" | "P" | "R" | "S" | "Q" | "Zs" | "Zt" })
  | (Projected & { kind: "stop"; reason: "W"; windowEnd: number })
  | (Projected & { kind: "stop"; reason: "B"; blocker: RuleIdentity })
  | (Projected & { kind: "unchanged" }) | StoredTagTerminal;

export const boundedTagReference = (value: unknown): value is string => typeof value === "string"
  && /^[A-Za-z0-9_.:-]{1,256}(?![\s\S])/.test(value);
// Every terminal fits this growth bound except its exact decimal policy revision.
export const channelTagTerminalGrowth = 1024;
export const isRuleId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{1,256}(?![\s\S])/.test(value);
export function tagPolicyRevision(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || !("v" in raw) || raw.v !== 1 || !("revision" in raw)) return null;
  return isTagPolicyRevision(raw.revision) ? raw.revision : null;
}

export function verifiedTagTerminal(row: Registration, snapshot: RegistrationSnapshot): ChannelTagTerminal | "unknown" | undefined {
  const terminal = row.terminal;
  if (terminal === undefined) return undefined;
  if (!terminal || row.stop !== undefined || row.decision !== undefined
    || !Number.isSafeInteger(terminal.at) || terminal.at < row.selectedAt || !Number.isSafeInteger(snapshot.head.lastTime)
    || terminal.at > snapshot.head.lastTime || !Number.isSafeInteger(terminal.predecessor)
    || terminal.predecessor < 1 || terminal.predecessor >= snapshot.revision
    || (terminal.revision !== null && !isTagPolicyRevision(terminal.revision))) return "unknown";
  const keys = Object.keys(terminal);
  const common = ["kind", "phase", "at", "predecessor", "revision"];
  const exact = (...extra: string[]): boolean => keys.length === common.length + extra.length
    && [...common, ...extra].every((key) => Object.hasOwn(terminal, key));
  switch (terminal.phase) {
    case "continuity": return exact("reason") && terminal.kind === "stop" && (terminal.reason === "A" || terminal.reason === "K") ? terminal : "unknown";
    case "before-target": return exact("reason") && terminal.kind === "stop" && ["A", "K", "P"].includes(terminal.reason) ? terminal : "unknown";
    case "failed-target": return exact("reason") && terminal.kind === "stop" && terminal.reason === "F" ? terminal : "unknown";
    case "projected":
      if (!boundedTagReference(terminal.ceiling)) return "unknown";
      if (terminal.kind === "unchanged") return exact("ceiling") && terminal.revision !== null ? terminal : "unknown";
      if (terminal.kind === "stored") return exact("ceiling", "savedRevision", "assignment", "audit", "work")
        && isTagPolicyRevision(terminal.revision) && isTagPolicyRevision(terminal.savedRevision) ? terminal : "unknown";
      if (terminal.kind !== "stop") return "unknown";
      if (terminal.reason === "W") return exact("ceiling", "reason", "windowEnd") && terminal.revision !== null
        && Number.isSafeInteger(terminal.windowEnd) && terminal.windowEnd > Math.floor(terminal.at / 1000) ? terminal : "unknown";
      if (terminal.reason !== "B") return exact("ceiling", "reason") && ["A", "K", "P", "R", "S", "Q", "Zs", "Zt"].includes(terminal.reason)
        && (["K", "P", "R"].includes(terminal.reason) || terminal.revision !== null) ? terminal : "unknown";
      return exact("ceiling", "reason", "blocker") && terminal.blocker && Object.keys(terminal.blocker).length === 2
        && isRuleId(terminal.blocker.id) && boundedTagReference(terminal.blocker.incarnation) ? terminal : "unknown";
    default: return "unknown";
  }
}
