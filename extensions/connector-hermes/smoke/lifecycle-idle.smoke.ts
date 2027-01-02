/**
 * What the Hermes hooks write into presence, and when the seat is idle.
 *
 * `gateway_startup` and `on_session_start` can land while a turn is running (an adapter reconnect, a
 * session start before the model's post_llm_call), so they go through `resetStatus`, which moves
 * presence and nothing else. A seat runs several chats at once under one status: it is idle once the
 * gateway has nothing in progress. How a turn the gateway took ended is read apart from that
 * (`turnFailure`).
 *
 * Run: pnpm smoke:hermes-lifecycle-idle
 */
import type { PresenceCondition } from "@cotal-ai/core";
import { gatewayIdle, hermesHookHandle, turnFailure } from "../src/hermes-hooks.js";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
};

/** The two doors a hook may write presence through, recorded by name. */
const calls: string[] = [];
const conditions: (PresenceCondition | null)[] = [];
let current = "idle";
const agent = {
  get status() { return current; },
  noteActivity() {},
  pendingWake: () => 0,
  async setStatus(status: string, activity?: string) {
    // As the real one does: a turn that starts takes the last one's condition away.
    if (current !== "working" && status === "working" && conditions.at(-1)) conditions.push(null);
    current = status;
    calls.push(`set:${status}${activity !== undefined ? `:${activity}` : ""}`);
  },
  async setCondition(condition: PresenceCondition | null) { conditions.push(condition); },
  async resetStatus(status: string, activity?: string) { calls.push(`reset:${status}${activity !== undefined ? `:${activity}` : ""}`); },
  async setActivity() { /* not a status write */ },
} as unknown as Parameters<typeof hermesHookHandle>[0];

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
check("a model call is a turn running: written through setStatus", calls.at(-1) === "set:working");

await hermesHookHandle(agent, { hook_event_name: "on_session_start" });
check("a session start writes idle through resetStatus, never setStatus: it is not a turn ending", calls.at(-1) === "reset:idle", calls);

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await hermesHookHandle(agent, { hook_event_name: "gateway_startup" });
check("a gateway (re)start writes idle the same way", calls.at(-1) === "reset:idle", calls);

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await hermesHookHandle(agent, { hook_event_name: "post_llm_call" });
check("and the end of a run still goes through setStatus",
  calls.filter((c) => c === "set:idle").length >= 1, calls);

await hermesHookHandle(agent, { hook_event_name: "pre_tool_call", tool_name: "terminal", tool_input: {} });
check("a tool with no arguments still has useful activity", calls.at(-1) === "set:working:terminal", calls.at(-1));

for (const field of ["command", "file_path", "path", "url", "query", "description"]) {
  await hermesHookHandle(agent, {
    hook_event_name: "pre_tool_call",
    tool_name: "terminal",
    tool_input: { [field]: "private-tool-input-canary" },
  });
  check(`${field} stays out of tool activity`, calls.at(-1) === "set:working:terminal", calls.at(-1));
  await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
  check(`the next model call retains only the tool name after ${field}`, calls.at(-1) === "set:working:terminal", calls.at(-1));
}

await hermesHookHandle(agent, { hook_event_name: "pre_tool_call", tool_name: "", tool_input: { command: "private-tool-input-canary" } });
check("a missing tool name does not expose its arguments", calls.at(-1) === "set:working", calls.at(-1));

await hermesHookHandle(agent, { hook_event_name: "pre_tool_call", tool_name: "terminal", tool_input: {} });
await hermesHookHandle(agent, { hook_event_name: "approval_wait", detail: "private-tool-input-canary" });
check("an approval wait names the tool, never what waits for approval", calls.at(-1) === "set:waiting:terminal", calls.at(-1));

// A model request that fails (`api_request_error`), with the reason and the status Hermes reports.
const shown = () => { const c = conditions.at(-1); return c && `${c.code}/${c.source}/${c.message}`; };
const refuse = (reason: unknown, status: unknown, retry = false, session = "s") => hermesHookHandle(agent, { hook_event_name: "api_request_error", session, reason, status, retry });
/** What the end of a turn that called its model in `session` says, when the gateway calls it a success, as it does for a refused request. */
const endOf = (session: string | undefined, outcome = "success") => turnFailure({ outcome, ...(session !== undefined ? { session } : {}) });
await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
check("a turn whose requests are answered writes no condition", conditions.length === 0, conditions);
await refuse("rate_limit", 429, true);
check("a request Hermes sends again by itself shows retrying, with Hermes's reason", shown() === "retrying/rate_limit/The turn failed and is tried again (429).", shown());
await hermesHookHandle(agent, { hook_event_name: "api_request_answered", session: "s" });
check("the next answer clears it", conditions.at(-1) === null, conditions);
check("and the turn then ends as done", endOf("s") === undefined, endOf("s"));
await hermesHookHandle(agent, { hook_event_name: "post_llm_call", session: "s" });
check("with an idle seat and no condition", calls.at(-1) === "set:idle" && conditions.at(-1) === null, conditions);

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await refuse("auth", 401);
check("a refused request shows its cause while the turn still runs", shown() === "auth/auth/The model provider refused the sign-in (401)." && agent.status === "working", shown());
check("the turn's end names that cause", endOf("s") === "The model provider refused the sign-in (401).", endOf("s"));
check("and the end of a turn in another session does not", endOf("t") === undefined, endOf("t"));
await gatewayIdle(agent, { idle: () => true });
check("a run Hermes gave up on ends idle, with the cause still shown", calls.at(-1) === "set:idle" && shown() === "auth/auth/The model provider refused the sign-in (401).", shown());
await hermesHookHandle(agent, { hook_event_name: "pre_llm_call", session: "s" });
check("the next turn starts without it", conditions.at(-1) === null && endOf("s") === undefined, conditions.at(-1));

for (const [why, end, says] of [
  ["a turn that was stopped", { outcome: "cancelled", session: "s" }, "The turn was stopped before it ended."],
  ["a turn the gateway calls failed", { outcome: "failure", session: "s" }, "Hermes reported that the turn failed."],
  ["a turn that never asked its model", { outcome: "success" }, "Hermes ended the turn without asking its model."],
  ["a turn whose gateway went away", undefined, "The Hermes gateway went away before it finished this turn, so how it ended is not known."],
] as const) check(`${why} is never done`, turnFailure(end) === says, turnFailure(end));

await hermesHookHandle(agent, { hook_event_name: "approval_wait" });
await gatewayIdle(agent, { idle: () => false });
check("an approval keeps the seat waiting while the gateway is busy", agent.status === "waiting", calls.at(-1));
await gatewayIdle(agent, { idle: () => true });
check("a run that ends under an approval nobody answered ends idle too", agent.status === "idle", calls.at(-1));
await hermesHookHandle(agent, { hook_event_name: "pre_llm_call", session: "s" });

await refuse("server_error", 500, true);
await gatewayIdle(agent, { idle: () => true });
check("a turn that ends between two attempts shows the cause, not retrying", shown() === "server/server_error/The model provider had an error (500).", shown());
for (const [reason, code] of [["timeout", "failed"], ["constructor", "failed"], ["No such: key-canary", "failed"], [undefined, "failed"], ["model_not_found", "model"]] as const) {
  await hermesHookHandle(agent, { hook_event_name: "pre_llm_call", session: "s" });
  await refuse(reason, undefined);
  const c = conditions.at(-1);
  check(`the reason ${JSON.stringify(reason)} reads ${code}`, c?.code === code && !JSON.stringify(c).includes("canary") && c.source === (reason?.includes(" ") ? undefined : reason), c);
}

// Two chats at once. Hermes tells no end of a turn that it gives up on.
const inChat = (session: string, hook_event_name: string, more: Record<string, unknown> = {}, idle?: boolean) =>
  hermesHookHandle(agent, { hook_event_name, session, ...more }, idle === undefined ? undefined : { idle: () => idle });
await gatewayIdle(agent, { idle: () => true });
await inChat("a", "pre_llm_call");
await inChat("b", "pre_llm_call");
await inChat("b", "post_llm_call", {}, false);
check("the end of one chat's turn leaves the seat working while another chat works", agent.status === "working", calls.at(-1));
await inChat("b", "on_session_end", {}, false);
check("and so does the end of its session", agent.status === "working", calls.at(-1));
await refuse("auth", 401, false, "a");
await inChat("b", "api_request_answered");
check("an answer in one chat leaves another chat's failure standing", shown() === "auth/auth/The model provider refused the sign-in (401).", shown());
check("only the failed chat's turn ends with it", endOf("a") === "The model provider refused the sign-in (401)." && endOf("b") === undefined, { a: endOf("a"), b: endOf("b") });
await inChat("a", "post_llm_call", {}, false);
check("the end of the failed run does not hide its cause from its turn's end", endOf("a") === "The model provider refused the sign-in (401).", endOf("a"));
await gatewayIdle(agent, { idle: () => true });
check("the idle gateway ends the work, with the cause still shown", calls.at(-1) === "set:idle" && shown() === "auth/auth/The model provider refused the sign-in (401).", { last: calls.at(-1), shown: shown() });
await inChat("a", "pre_llm_call");
await inChat("b", "pre_llm_call");
await refuse("auth", 401, false, "a");
await inChat("a", "api_request_answered");
await gatewayIdle(agent, { idle: () => true });
check("a chat whose request was answered after all leaves nothing behind", calls.at(-1) === "set:idle" && endOf("a") === undefined && shown() === null, { last: calls.at(-1), shown: shown() });

const EXPECTED_CELLS = 48;
console.log(`hermes-lifecycle-idle.smoke: ${pass} passed, ${fail} failed`);
if (pass + fail !== EXPECTED_CELLS) { console.log(`SUITE INCOMPLETE — ran ${pass + fail} of ${EXPECTED_CELLS} cells`); process.exit(1); }
process.exit(fail === 0 ? 0 : 1);
