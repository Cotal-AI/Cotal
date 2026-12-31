import { peerLabel, sharedNameIds, type FlagSpec, type FlagValues, type ParsedArgs, type Presence, type PresenceCondition } from "@cotal-ai/core";
import { CommandFailure, recordOperationSpace, spaceStreamsExpected, isCommandFailure, isConnectRefusal, isMeshRegistryError, jsonFlag, plainFlag, presentationOf, targetFlags, writeResult, type Cell, type Column, type OutputWarning, type Report, type Styled } from "@cotal-ai/workspace";
import { openTransient } from "../lib/transient.js";
import { registryFailure } from "../lib/registry-errors.js";
import { chatStreamGone, streamsAbsent } from "../lib/space-streams.js";
import { recordTelemetryError } from "../telemetry.js";
import { activityAge, c, presenceFacts } from "../ui.js";
import { readSeats, type SeatCensus } from "./agents.js";
import { managerLabel } from "@cotal-ai/workspace/control";

const waitingFlag = { name: "waiting", type: "boolean", description: "only rows that are waiting or report a condition" } as const;
const allFlag = { name: "all", type: "boolean", description: "also list infrastructure endpoints such as the manager" } as const;
export const whoFlags = [...targetFlags, waitingFlag, allFlag, jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];

/** How long `who` waits for the presence watch's first snapshot before it reports the roster incomplete. */
const SNAPSHOT_MS = 3_000;

/** One participant as `who` reports it. `managed` is whether a manager answered for this seat: `null`
 *  when no answering manager could say (and for infrastructure endpoints, which no manager runs). */
export interface WhoRow {
  readonly name: string;
  readonly id: string;
  readonly role: string | null;
  readonly kind: string;
  readonly sessionKind: string | null;
  readonly status: Presence["status"];
  readonly condition: PresenceCondition | null;
  readonly activity: string | null;
  readonly statusSince: string | null;
  readonly activeAt: string | null;
  readonly attention: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly host: string | null;
  readonly managed: boolean | null;
  readonly lifecycleUid: string | null;
}

/** What `cotal who` read. `managers` says how `managed` was decided: a complete roster had no manager,
 *  every manager answered, only some did, this identity may not ask them, or the census was unread. */
export interface WhoResult {
  readonly kind: "roster";
  readonly view: "current" | "stale" | "unpopulated";
  readonly managers: "none-present" | "complete" | "partial" | "denied" | "unread";
  readonly hidden: number;
  readonly items: WhoRow[];
}

const iso = (ms: number | undefined): string | null => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const metaText = (p: Presence, key: string): string | null => {
  const value = p.card.meta?.[key];
  return typeof value === "string" && value ? value : null;
};
const isManager = (p: Presence): boolean => p.card.kind === "endpoint" && p.card.role === "manager" && p.status !== "offline";
/** A chat session is an endpoint a person drives, so it is listed with the agents and is not infrastructure. */
const isChatSession = (p: Presence): boolean => metaText(p, "sessionKind") === "chat";

/** What one manager census says about each seat, matched on the seat's incarnation. A seat a manager
 *  listed is managed. Only a census where every registered instance answered can say a seat is not:
 *  one manager (user mode, which answers for the caller's own seats) or an incomplete census leaves
 *  every other seat unknown, and says so. `warnings` are the parts the census could not read;
 *  `labels` say how far the identity's grant reached, which is not a part left unread. */
export function judgeSeats(census: Pick<SeatCensus, "items" | "target" | "partial" | "warnings">): {
  managers: "complete" | "partial";
  runs: (p: Pick<Presence, "lifecycleUid">) => boolean | null;
  warnings: OutputWarning[];
  labels: OutputWarning[];
  /** On a user-auth mesh, the Next that names your managers that did not answer. */
  remedy?: string;
} {
  const uids = new Set(census.items.map((row) => (row as { lifecycleUid?: unknown }).lifecycleUid).filter((uid): uid is string => typeof uid === "string"));
  const everyManager = census.target.scope === "all-managers" && !census.partial;
  const labels: OutputWarning[] = [];
  if (!everyManager && !census.partial)
    labels.push({ code: "MANAGED_SCOPE", target: census.target, message: "the manager answered for this identity's own seats only, so other seats show managed as unknown" });
  return {
    managers: everyManager ? "complete" : "partial",
    runs: (p) => (p.lifecycleUid !== undefined && uids.has(p.lifecycleUid) ? true : everyManager ? false : null),
    warnings: [...census.warnings],
    labels,
    ...(census.target.scope === "your-managers" && census.partial?.remedy ? { remedy: census.partial.remedy } : {}),
  };
}

/** `cotal who`: the live roster of the selected space, with whether a manager runs each seat. */
export async function who(args: ParsedArgs): Promise<void> {
  const v = args.values as FlagValues<typeof whoFlags>;
  const presentation = presentationOf(v);
  const scope = v.all ? "all" : v.waiting ? "waiting" : "agents";
  const warnings: OutputWarning[] = [];
  // How far this identity's grant reaches. The roster is still read in full, so these are reported
  // with the warnings but do not make the run partial.
  const labels: OutputWarning[] = [];
  const errors: string[] = [];
  const { ep, space, connection } = await openTransient(v, "who", {
    throwOnRefusal: true,
    // Keep the presence watch states and permission diagnostics on credentialed meshes. On an open
    // mesh, the transient endpoint reads presence once without creating its bucket.
    watch: true,
    presenceOnly: true,
    report: (level, e) => (level === "error" ? errors.push(e.message) : console.error(c.yellow(`! ${e.message}`))),
  }).catch((e: unknown) => {
    if (isMeshRegistryError(e)) throw registryFailure(e);
    if (isConnectRefusal(e) || isCommandFailure(e)) throw e;
    const message = e instanceof Error ? e.message : String(e);
    if (/permission/i.test(message))
      throw new CommandFailure("refused", "PERMISSION_DENIED", `this identity may not read the roster: ${message}`);
    throw new CommandFailure("failed", "OPERATION_FAILED", `could not open the roster: ${message}`);
  });
  const target = { space, scope };
  recordOperationSpace(space);
  let roster: Presence[];
  let view: WhoResult["view"];
  try {
    await ep.waitForPresenceSnapshot(SNAPSHOT_MS);
    const pv = ep.presenceView();
    view = pv.state;
    roster = ep.getRoster();
    // An open space is read once, and that read takes a bucket a space delete removed for an empty one.
    if (connection.mode === "open" && spaceStreamsExpected(space, "open") && await chatStreamGone(ep)) throw streamsAbsent(connection);
    if (pv.state === "unpopulated")
      warnings.push({ code: "ROSTER_INCOMPLETE", target, message: `the roster snapshot did not finish within ${SNAPSHOT_MS / 1000}s, so rows may be missing` });
    if (pv.state === "stale")
      warnings.push({ code: "ROSTER_STALE", target, message: `no presence update arrived within the liveness window, so rows are last-known as of ${iso(pv.staleSince)}` });
    for (const message of errors) warnings.push({ code: "ROSTER_ERROR", target, message });
  } finally {
    await ep.stop();
  }

  // Only a complete roster can rule out a manager without asking one. Keep this separate from
  // the census warnings below: a manager that fails to answer does not invalidate the roster.
  const rosterComplete = warnings.length === 0;
  let managers: WhoResult["managers"] = rosterComplete ? "none-present" : "unread";
  let remedy: string | undefined;
  let runs = (_p: Presence): boolean | null => rosterComplete ? false : null;
  if (roster.some(isManager) && v.creds !== undefined) {
    // A credential passed with --creds carries no endpoint-caller triple, and this command cannot
    // mint one for it, so the managers are not asked. That is how far this identity reaches, as for
    // one the managers refuse, and not a part left unread.
    managers = "denied";
    runs = () => null;
    labels.push({ code: "MANAGERS_DENIED", target, message: "a credential passed with --creds carries no caller the managers accept from this command, so every seat shows managed as unknown" });
  } else if (roster.some(isManager)) {
    try {
      const judged = judgeSeats(await readSeats(v, "ps", undefined));
      managers = judged.managers;
      runs = judged.runs;
      warnings.push(...judged.warnings);
      labels.push(...judged.labels);
      remedy = judged.remedy;
    } catch (e) {
      if (!isCommandFailure(e) && !isConnectRefusal(e)) throw e;
      const failure = isConnectRefusal(e) ? e.failure() : e;
      runs = () => null;
      if (failure.code === "PERMISSION_DENIED") {
        managers = "denied";
        labels.push({ code: "MANAGERS_DENIED", target, message: "this identity may not ask the managers which seats they run, so every seat shows managed as unknown" });
      } else {
        managers = "unread";
        recordTelemetryError("the Manager census could not be read during the roster check");
        warnings.push({ code: "MANAGERS_UNREAD", target, message: `could not ask the managers which seats they run: ${failure.message}` });
      }
    }
  }

  if (!rosterComplete) recordTelemetryError("the presence roster could not be read completely");
  const shared = sharedNameIds(roster);
  const listed = roster.filter((p) => v.all || p.card.kind !== "endpoint" || isChatSession(p));
  const items = listed
    .filter((p) => !v.waiting || p.status === "waiting" || p.condition !== undefined)
    .map((p): WhoRow => ({
      name: p.card.name,
      id: p.card.id,
      role: p.card.role ?? null,
      kind: p.card.kind ?? "endpoint",
      sessionKind: metaText(p, "sessionKind"),
      status: p.status,
      condition: p.condition ?? null,
      activity: p.activity ?? null,
      statusSince: iso(p.statusSince),
      activeAt: iso(p.activeAt),
      attention: p.attention ?? null,
      harness: metaText(p, "connector"),
      model: metaText(p, "model"),
      host: metaText(p, "host"),
      managed: p.card.kind === "endpoint" ? null : runs(p),
      lifecycleUid: p.lifecycleUid ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const result: WhoResult = { kind: "roster", view, managers, hidden: roster.length - listed.length, items };
  const unread = warnings.length;
  writeResult(
    presentation,
    {
      command: "who",
      target,
      result,
      completeness: unread ? "partial" : "complete",
      warnings: [...warnings, ...labels],
      ...(unread ? { partial: { message: `who could not read ${unread === 1 ? "one part" : `${unread} parts`} of what it reports; the warnings name ${unread === 1 ? "it" : "each"}`, ...(remedy ? { remedy } : {}) } } : {}),
    },
    (r) => whoView(r, space, scope, shared, roster, { waiting: Boolean(v.waiting), rosterComplete }),
  );
}

/** The name a who row shows. A blank roster name is not a label, so the row uses the id. */
export function whoLabel(name: string, id: string, role?: string | null): string {
  return peerLabel({ name: name.trim() ? name : id, ...(role ? { role } : {}) });
}

const STATUS_TONE: Record<Presence["status"], Styled["tone"]> = { working: "ok", waiting: "waiting", idle: undefined, asleep: "hint", offline: "hint" };
const STATUS_MARK: Record<Presence["status"], string> = { working: "●", waiting: "◐", idle: "○", asleep: "☾", offline: "⨯" };

function whoView(r: WhoResult, space: string, scope: "all" | "waiting" | "agents", shared: ReadonlySet<string>, roster: readonly Presence[], { waiting, rosterComplete }: { waiting: boolean; rosterComplete: boolean }): Report {
  const all = scope === "all";
  const now = Date.now();
  const byId = new Map(roster.map((p) => [p.card.id, p]));
  const columns: Column[] = [
    { key: "name", label: "Agent" },
    ...(all || r.items.some((row) => row.sessionKind === "chat") ? [{ key: "kind", label: "Kind" }] : []),
    { key: "status", label: "State" },
    { key: "attention", label: "Attention" },
    { key: "harness", label: "Application" },
    { key: "model", label: "Model" },
    { key: "host", label: "Host" },
    { key: "managed", label: "Managed" },
    { key: "activity", label: "Activity" },
  ];
  const rows = r.items.map((row): Record<string, Cell> => {
    const p = byId.get(row.id);
    const facts = p ? presenceFacts(p, now) : { condition: "", ages: "" };
    // A live manager shows by its name, or by `<host>/<runtime>` when it was started without one.
    const label = p && isManager(p) ? `manager ${peerLabel({ name: managerLabel(p) })}` : whoLabel(row.name, row.id, row.role);
    return {
      name: shared.has(row.id) ? `${label} [${row.id}]` : label,
      kind: row.sessionKind === "chat" ? "chat session" : row.kind,
      status: { text: `${row.status === "working" ? "working · progress unknown" : row.status}${facts.condition}`, tone: STATUS_TONE[row.status], mark: STATUS_MARK[row.status] },
      attention: row.attention ?? "-",
      harness: row.harness ?? "-",
      model: row.model ?? "-",
      host: row.host ?? "-",
      managed: row.managed === null ? (row.kind === "endpoint" ? "-" : { text: "unknown", tone: "waiting" }) : row.managed ? "yes" : "no",
      activity: `${row.activity ?? ""}${p && row.activity ? activityAge(p, now) : ""}${facts.ages.replace(/^ · /, row.activity ? " · " : "")}` || "-",
    };
  });
  const notes: Cell[] = [];
  if (!r.items.length) {
    const text = rosterComplete ? `no ${all ? "participants" : "agents"} ${waiting ? "match --waiting" : "present"} in ${space}`
      : `the partial roster has no ${all ? "participant" : "agent"} rows${waiting ? " matching --waiting" : ""} to show in ${space}`;
    notes.push({ text, tone: "hint" });
  }
  if (r.hidden && !all) {
    const change = scope === "waiting" ? "`--all` instead of `--waiting`" : "`--all`";
    notes.push({ text: `${r.hidden} infrastructure ${r.hidden === 1 ? "endpoint is" : "endpoints are"} not listed; repeat this command with ${change} to list them`, tone: "hint" });
  }
  return {
    sections: [
      {
        title: `Who's here · ${space}`,
        blocks: [
          ...(r.items.length ? [{ kind: "table" as const, columns, rows }] : []),
          ...(notes.length ? [{ kind: "lines" as const, lines: notes }] : []),
        ],
      },
    ],
  };
}
