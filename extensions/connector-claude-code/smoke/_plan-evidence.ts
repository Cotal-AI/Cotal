/**
 * What proves Claude stayed in plan mode after a Keep planning answer, as the live permission suite
 * judges it. No hook Claude runs on its own can be ordered against the answer: a `Notification` can
 * start while the dialog is up and carry the mode from then. So the suite causes its own evidence.
 * After the denied turn's `Stop`, it sends one more main-session prompt carrying a fresh nonce. That
 * prompt's `UserPromptSubmit` input is the evidence, and it must carry `permission_mode: "plan"`.
 * Claude cannot run that hook before the suite sends the prompt, so it comes after the answer by
 * construction. The hooks reference lists `permission_mode` among the common input fields and shows it
 * on `UserPromptSubmit` (https://code.claude.com/docs/en/hooks#userpromptsubmit-input). Every other
 * input, `Notification` included, is neither evidence nor a veto.
 *
 * One selector, {@link followUpSubmit}, decides both when the suite stops waiting and what it judges:
 * the main-session `UserPromptSubmit` whose prompt, trimmed, is exactly the text the suite sent. A
 * prompt that only quotes it, and a subagent's, are neither. Claude Code can fire a prompt's
 * `UserPromptSubmit` when the prompt is queued, before the running turn's `Stop`. So the suite first
 * waits for the denied turn's own `Stop` ({@link deniedTurnStop}: the first main-session `Stop` the hub
 * numbered after the plan hook), then sends the follow-up. The follow-up turn's end
 * ({@link followUpStop}) is the first main-session `Stop` numbered after both that `Stop` and the
 * follow-up's submit, so the earlier turn's `Stop` can never pass for it.
 */

/** One hook input as the live suite records it: the hub's arrival number, and the event Claude sent. */
export interface HookRecord {
  readonly seq: number;
  readonly event: {
    readonly hook_event_name?: unknown;
    readonly agent_id?: unknown;
    readonly permission_mode?: unknown;
    readonly prompt?: unknown;
  };
}

const mainSession = (r: HookRecord): boolean => r.event.agent_id === undefined || r.event.agent_id === "";

/** The main-session `UserPromptSubmit` of the prompt the suite sent, `sent`, or undefined. */
export function followUpSubmit(records: readonly HookRecord[], sent: string): HookRecord | undefined {
  return records.find((r) => r.event.hook_event_name === "UserPromptSubmit" && mainSession(r)
    && typeof r.event.prompt === "string" && r.event.prompt.trim() === sent.trim());
}

const mainStop = (r: HookRecord): boolean => r.event.hook_event_name === "Stop" && mainSession(r);

/** The denied turn's own `Stop`: the first main-session `Stop` the hub numbered after the plan hook's
 *  run, `planSeq`, or undefined. */
export function deniedTurnStop(records: readonly HookRecord[], planSeq: number): HookRecord | undefined {
  return records.find((r) => mainStop(r) && r.seq > planSeq);
}

/** The follow-up turn's own `Stop`: the first main-session `Stop` numbered after both the denied turn's
 *  `Stop` and the follow-up's submit, or undefined. A submit that fired while the denied turn was still
 *  running (a queued prompt) therefore never takes that turn's `Stop`. */
export function followUpStop(records: readonly HookRecord[], sent: string, planSeq: number): HookRecord | undefined {
  const submit = followUpSubmit(records, sent);
  const denied = deniedTurnStop(records, planSeq);
  if (!submit || !denied) return undefined;
  const after = Math.max(submit.seq, denied.seq);
  return records.find((r) => mainStop(r) && r.seq > after);
}

/** Whether the records prove Claude stayed in plan mode: the follow-up's submit names
 *  `permission_mode: "plan"`. Says why not when they do not. */
export function planKept(records: readonly HookRecord[], sent: string): { ok: true } | { ok: false; why: string } {
  const submit = followUpSubmit(records, sent);
  if (!submit) return { ok: false, why: "no main-session UserPromptSubmit is the follow-up prompt the suite sent" };
  if (submit.event.permission_mode !== "plan")
    return { ok: false, why: `the follow-up prompt's UserPromptSubmit names mode ${String(submit.event.permission_mode)}` };
  return { ok: true };
}
