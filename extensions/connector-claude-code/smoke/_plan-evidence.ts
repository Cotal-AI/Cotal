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
 * prompt that only quotes it, and a subagent's, are neither. The follow-up turn's end is the first
 * main-session `Stop` the hub numbered after that submit ({@link followUpStop}): Claude runs it only
 * after the submit hook answered, so a roster that still shows the earlier turn idle cannot pass for it.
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

/** The first main-session `Stop` the hub numbered after the follow-up's submit, or undefined. */
export function followUpStop(records: readonly HookRecord[], sent: string): HookRecord | undefined {
  const submit = followUpSubmit(records, sent);
  if (!submit) return undefined;
  return records.find((r) => r.event.hook_event_name === "Stop" && mainSession(r) && r.seq > submit.seq);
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
