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
 */

/** One hook input as the live suite records it: the event Claude sent. */
export interface HookRecord {
  readonly event: {
    readonly hook_event_name?: unknown;
    readonly agent_id?: unknown;
    readonly permission_mode?: unknown;
    readonly prompt?: unknown;
  };
}

/** Whether the records prove Claude stayed in plan mode: the main-session `UserPromptSubmit` whose
 *  prompt carries `nonce` names `permission_mode: "plan"`. Says why not when they do not. */
export function planKept(records: readonly HookRecord[], nonce: string): { ok: true } | { ok: false; why: string } {
  const submit = records.find((r) => r.event.hook_event_name === "UserPromptSubmit"
    && (r.event.agent_id === undefined || r.event.agent_id === "")
    && typeof r.event.prompt === "string" && r.event.prompt.includes(nonce));
  if (!submit) return { ok: false, why: "no main-session UserPromptSubmit carries the follow-up prompt's nonce" };
  if (submit.event.permission_mode !== "plan")
    return { ok: false, why: `the follow-up prompt's UserPromptSubmit names mode ${String(submit.event.permission_mode)}` };
  return { ok: true };
}
