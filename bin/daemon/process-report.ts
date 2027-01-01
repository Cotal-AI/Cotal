/** The agents of an account's hosted Managers, as the account may see them: which one, since when, and how it ended.
 *  No folder, model, command, chat or title is part of it. */
import type { EndedAgent, InventoryAgent } from "./agents.js";

/** The most rows that the host keeps, in all and for one space. */
const ROWS_MAX = 64, SPACE_ROWS_MAX = 32, TEXT_MAX = 128;

type ProcessFacts = { readonly spaceId: string; readonly name: string; readonly startedAt: string } & (
  | { readonly state: "running" }
  | { readonly state: "exited"; readonly exitedAt?: string; readonly reason?: EndedAgent["reason"] });
type ProcessRow = { readonly lifecycleUid: string } & ProcessFacts;

/** `partial`: a Manager did not answer or still takes agents back, or a row could not be shown. `truncated`: there are more agents than the host keeps. */
export interface ProcessReport { readonly completeness: "complete" | "truncated" | "partial"; readonly items: readonly ProcessRow[] }

/** One space's agents on this computer. Without `agents` its Manager did not answer. */
export interface LocalProcesses { readonly space: string; readonly agents?: readonly InventoryAgent[]; readonly ended?: readonly EndedAgent[]; readonly takingBack?: true }

const shown = (text: string | undefined): text is string => text !== undefined && text.length > 0 && text.length <= TEXT_MAX && !/[\u0000-\u001f\u007f]/.test(text);
const time = (text: string): string => new Date(text).toISOString();
const runningFirst = (rows: readonly ProcessRow[]): ProcessRow[] => [...rows.filter(row => row.state === "running"), ...rows.filter(row => row.state !== "running")];

/** `spaces` holds the account's own spaces on this computer, each name with its catalog id. Every other space is left out. */
export function processReport(spaces: ReadonlyMap<string, string>, hosts: readonly LocalProcesses[]): ProcessReport {
  let partial = false, truncated = false;
  const all: ProcessRow[] = [];
  for (const { space, agents, ended = [], takingBack } of hosts) {
    const spaceId = spaces.get(space);
    if (spaceId === undefined) continue;
    if (!agents || takingBack) partial = true;
    if (!agents) continue;
    const rows = new Map<string, ProcessRow>();
    const add = (lifecycleUid: string | undefined, facts: ProcessFacts) => {
      if (!shown(spaceId) || !shown(lifecycleUid) || !shown(facts.name)) { partial = true; return; }
      if (!rows.has(lifecycleUid)) rows.set(lifecycleUid, { lifecycleUid, ...facts });
    };
    for (const { lifecycleUid, name, startedAt, state } of agents) add(lifecycleUid, { spaceId, name, startedAt: time(startedAt), state });
    for (const { lifecycleUid, name, startedAt, endedAt, reason } of ended)
      add(lifecycleUid, { spaceId, name, startedAt: time(startedAt), state: "exited", exitedAt: time(endedAt), ...(reason ? { reason } : {}) });
    if (rows.size > SPACE_ROWS_MAX) truncated = true;
    all.push(...runningFirst([...rows.values()]).slice(0, SPACE_ROWS_MAX));
  }
  if (all.length > ROWS_MAX) truncated = true;
  return { completeness: partial ? "partial" : truncated ? "truncated" : "complete", items: runningFirst(all).slice(0, ROWS_MAX) };
}
