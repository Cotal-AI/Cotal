/**
 * What proves Claude stayed in plan mode after a Keep planning answer, as the live permission suite
 * judges it. The cutoff is the plan hook's own end, when Claude has its answer: only hook inputs after
 * it count. The turn's own `Stop`, or a later main-session event, must carry
 * `permission_mode: "plan"`, and no counted input may carry another mode. A plan-mode input logged
 * while the dialog was up, also one while the answer was in flight, proves nothing about the answer.
 */

/** One hook input as the live suite records it: its arrival order and the event Claude sent. */
export interface HookRecord {
  readonly seq: number;
  readonly event: { readonly hook_event_name?: unknown; readonly agent_id?: unknown; readonly permission_mode?: unknown };
}

/** Whether the records after `answeredAt` (the plan hook's end) prove Claude stayed in plan mode,
 *  and why not when they do not. */
export function planKept(records: readonly HookRecord[], answeredAt: number): { ok: true } | { ok: false; why: string } {
  const after = records.filter((r) => r.seq > answeredAt && typeof r.event.permission_mode === "string");
  if (after.length === 0) return { ok: false, why: "no hook input after the answer names a permission mode" };
  const other = after.find((r) => r.event.permission_mode !== "plan");
  if (other) return { ok: false, why: `a hook input after the answer names mode ${String(other.event.permission_mode)}` };
  const main = after.some((r) => (r.event.agent_id === undefined || r.event.agent_id === "") && r.event.permission_mode === "plan");
  if (!main) return { ok: false, why: "no main-session hook input after the answer, such as the turn's Stop, names plan" };
  return { ok: true };
}
