/**
 * What proves Claude stayed in plan mode after a Keep planning answer, as the live permission suite
 * judges it. Each hook process stamps the system-wide monotonic clock (`process.hrtime.bigint()`) when
 * it starts, and the plan hook stamps it again immediately before it writes its decision. The cutoff is
 * that decision stamp: Claude can only start a later hook after reading the decision, so a hook input
 * counts when its start stamp is greater. The order does not depend on how the suite's hub scheduled
 * its callbacks or numbered the inputs. The turn's own `Stop`, or a later main-session event, must
 * carry `permission_mode: "plan"`, and no counted input may carry another mode. An input that started
 * while the dialog was up, also one while the answer was in flight, proves nothing about the answer.
 */

/** One hook input as the live suite records it: when its process started, and the event Claude sent.
 *  `seq` is the hub's numbering, kept for the log; it decides nothing here. */
export interface HookRecord {
  readonly seq: number;
  readonly startedAt: bigint;
  readonly event: { readonly hook_event_name?: unknown; readonly agent_id?: unknown; readonly permission_mode?: unknown };
}

/** Whether the records that started after `decidedAt` (the plan hook's decision stamp) prove Claude
 *  stayed in plan mode, and why not when they do not. */
export function planKept(records: readonly HookRecord[], decidedAt: bigint): { ok: true } | { ok: false; why: string } {
  const after = records.filter((r) => r.startedAt > decidedAt && typeof r.event.permission_mode === "string");
  if (after.length === 0) return { ok: false, why: "no hook input that started after the decision names a permission mode" };
  const other = after.find((r) => r.event.permission_mode !== "plan");
  if (other) return { ok: false, why: `a hook input that started after the decision names mode ${String(other.event.permission_mode)}` };
  const main = after.some((r) => (r.event.agent_id === undefined || r.event.agent_id === "") && r.event.permission_mode === "plan");
  if (!main) return { ok: false, why: "no main-session hook input that started after the decision, such as the turn's Stop, names plan" };
  return { ok: true };
}
