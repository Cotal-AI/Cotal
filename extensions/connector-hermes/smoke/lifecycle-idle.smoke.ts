/**
 * A Hermes lifecycle idle is not a turn ending.
 *
 * `MeshAgent.setStatus` reads working→idle as the seat finishing its turn and auto-yields `done`
 * for every surfaced run turn. `gateway_startup` and `on_session_start` write idle too, and either
 * can land while a turn is running (an adapter reconnect, a session start before the model's
 * post_llm_call). Routed through `setStatus` they yielded work the model had not finished; the
 * hook handle routes them through `resetStatus`, which moves presence and nothing else. The Claude
 * Code adapter had the same defect on `SessionStart` and the same repair.
 *
 * Run: pnpm smoke:hermes-lifecycle-idle
 */
import type { PresenceCondition } from "@cotal-ai/core";
import { gatewayIdle, hermesHookHandle } from "../src/hermes-hooks.js";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
};

/** The two doors a hook may write presence through, recorded by name. */
const calls: string[] = [];
const conditions: (PresenceCondition | null)[] = [];
let failure: string | undefined;
let current = "idle";
const agent = {
  get status() { return current; },
  noteActivity() {},
  pendingWake: () => 0,
  async setStatus(status: string, activity?: string, failed?: string) {
    // As the real one does: a turn that starts takes the last one's condition away.
    if (current !== "working" && status === "working" && conditions.at(-1)) conditions.push(null);
    current = status;
    failure = failed;
    calls.push(`set:${status}${activity !== undefined ? `:${activity}` : ""}`);
  },
  async setCondition(condition: PresenceCondition | null) { conditions.push(condition); },
  async resetStatus(status: string, activity?: string) { calls.push(`reset:${status}${activity !== undefined ? `:${activity}` : ""}`); },
  async setActivity() { /* not a status write */ },
} as unknown as Parameters<typeof hermesHookHandle>[0];

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
check("a model call is a turn running: written through setStatus, which is the boundary's door", calls.at(-1) === "set:working");

await hermesHookHandle(agent, { hook_event_name: "on_session_start" });
check("a session start writes idle through resetStatus, never setStatus: it is not a turn ending", calls.at(-1) === "reset:idle", calls);

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await hermesHookHandle(agent, { hook_event_name: "gateway_startup" });
check("a gateway (re)start writes idle the same way", calls.at(-1) === "reset:idle", calls);

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await hermesHookHandle(agent, { hook_event_name: "post_llm_call" });
check("and a real ending still goes through setStatus, so the boundary is not disarmed",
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
const refuse = (reason: unknown, status: unknown, retry = false) => hermesHookHandle(agent, { hook_event_name: "api_request_error", reason, status, retry });
await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
check("a turn whose requests are answered writes no condition", conditions.length === 0, conditions);
await refuse("rate_limit", 429, true);
check("a request Hermes sends again by itself shows retrying, with Hermes's reason", shown() === "retrying/rate_limit/The turn failed and is tried again (429).", shown());
await hermesHookHandle(agent, { hook_event_name: "api_request_answered" });
check("the next answer clears it", conditions.at(-1) === null, conditions);
await hermesHookHandle(agent, { hook_event_name: "post_llm_call" });
check("and the turn then ends as done", calls.at(-1) === "set:idle" && failure === undefined && conditions.at(-1) === null, { failure, conditions });

await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
await refuse("auth", 401);
check("a refused request shows its cause while the turn still runs", shown() === "auth/auth/The model provider refused the sign-in (401)." && agent.status === "working", shown());
await gatewayIdle(agent, { idle: () => true });
check("a run Hermes gave up on ends idle, with the cause still shown", calls.at(-1) === "set:idle" && shown() === "auth/auth/The model provider refused the sign-in (401).", shown());
check("and its run turns yield blocked with that cause", failure === "The model provider refused the sign-in (401).", failure);
await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
check("the next turn starts without it", conditions.at(-1) === null, conditions.at(-1));

await refuse("server_error", 500, true);
await gatewayIdle(agent, { idle: () => true });
check("a turn that ends between two attempts shows the cause, not retrying", shown() === "server/server_error/The model provider had an error (500).", shown());
for (const [reason, code] of [["timeout", "failed"], ["constructor", "failed"], ["No such: key-canary", "failed"], [undefined, "failed"], ["model_not_found", "model"]] as const) {
  await hermesHookHandle(agent, { hook_event_name: "pre_llm_call" });
  await refuse(reason, undefined);
  const c = conditions.at(-1);
  check(`the reason ${JSON.stringify(reason)} reads ${code}`, c?.code === code && !JSON.stringify(c).includes("canary") && c.source === (reason?.includes(" ") ? undefined : reason), c);
}

// Two chats at once. Hermes tells no end of a turn that it gives up on.
const inChat = (session: string, hook_event_name: string, more: Record<string, unknown> = {}, idle?: boolean) =>
  hermesHookHandle(agent, { hook_event_name, session, ...more }, idle === undefined ? undefined : { idle: () => idle });
const refusedIn = (session: string) => inChat(session, "api_request_error", { reason: "auth", status: 401, retry: false });
await gatewayIdle(agent, { idle: () => true });
await inChat("a", "pre_llm_call");
await inChat("b", "pre_llm_call");
await refusedIn("a");
await inChat("b", "api_request_answered");
check("an answer in one chat leaves another chat's failure standing", shown() === "auth/auth/The model provider refused the sign-in (401).", shown());
await inChat("b", "post_llm_call", {}, false);
check("and the end of that turn does not end the failed one as done", agent.status === "working", calls.at(-1));
await gatewayIdle(agent, { idle: () => true });
check("the idle gateway then ends it with its cause", calls.at(-1) === "set:idle" && failure === "The model provider refused the sign-in (401).", { last: calls.at(-1), failure });
await inChat("b", "pre_llm_call");
await inChat("b", "post_llm_call", {}, false);
check("the next turn ends as done", calls.at(-1) === "set:idle" && failure === undefined, { last: calls.at(-1), failure });
await inChat("a", "pre_llm_call");
await inChat("b", "pre_llm_call");
await refusedIn("a");
await inChat("a", "api_request_answered");
await inChat("b", "post_llm_call", {}, false);
check("a chat whose request was answered after all holds nothing back", calls.at(-1) === "set:idle" && failure === undefined && shown() === null, { last: calls.at(-1), failure, shown: shown() });
await inChat("a", "pre_llm_call");
await refusedIn("a");
await inChat("a", "post_llm_call", {}, false);
check("a turn that ends with its own request refused yields blocked at once", calls.at(-1) === "set:idle" && failure === "The model provider refused the sign-in (401).", { last: calls.at(-1), failure });

const EXPECTED_CELLS = 39;
console.log(`hermes-lifecycle-idle.smoke: ${pass} passed, ${fail} failed`);
if (pass + fail !== EXPECTED_CELLS) { console.log(`SUITE INCOMPLETE — ran ${pass + fail} of ${EXPECTED_CELLS} cells`); process.exit(1); }
process.exit(fail === 0 ? 0 : 1);
