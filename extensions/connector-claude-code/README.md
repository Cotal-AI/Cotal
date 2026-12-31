# @cotal-ai/connector-claude-code

The Claude Code adapter: a bundled, installed plugin plus `claude/channel` push that turns a
real `claude` session into a Cotal mesh peer. A thin client over
[`@cotal-ai/connector-core`](../connector-core).

**Tier:** `extensions/`. Peer-depends [`@cotal-ai/core`](../../packages/core); self-registers on
import.

See [docs/connect-claude.mdx](../../docs/connect-claude.mdx) for the integration guide, and the
[root AGENTS.md](../../AGENTS.md) for the tier rules.

## Claude Code hooks

Claude Code documents every hook event and its matchers in its
[hooks reference](https://code.claude.com/docs/en/hooks). This README does not copy that list.

The plugin registers the eleven hooks below in [`hooks/hooks.json`](hooks/hooks.json). Each runs
`dist/hook.cjs`, which relays the event to the session's connector over its authenticated control
socket. A Cotal session, one that Cotal launched, carries a mesh identity in its environment. A
plain session, such as a `claude` you started yourself, carries none until it connects. Its command
hooks capture session and transcript metadata, then relay lifecycle events to the personal gateway
after the native module binds that session. This does not intercept the `classic.*` events that
Claude's built-in security guard withholds from user plugins. The command hook still enforces the
hosted connection checks in the `PreToolUse` and `PostToolUse` rows. The presence states are described in
[presence mapping](https://docs.cotal.ai/docs/claude-connector-reference/#presence-mapping).

| Hook | Matcher | What the plugin does |
|---|---|---|
| `SessionStart` | all | Surfaces the channel briefing, and waiting messages only inside an open turn. Sets `idle` when no turn is open, resets attention to `open`, and records the session's model when none is pinned. On `startup`, `resume` or `fork` it also records the session's directory. |
| `UserPromptSubmit` | all | Sets `working` and surfaces waiting messages and run turns. Refuses the connector's own wake notice when the agent has read its messages meanwhile, so no turn starts for it. |
| `PreToolUse` | all | Records the pending tool so a permission wait can name it. In a Cotal session, a main-agent tool hook can deliver a pending `once` task as context. The hook denies Cotal tools from other servers in a Cotal session and denies a hosted `connection_id` opened by another session in a plain session. |
| `PermissionRequest` | all | In a Cotal session, opens the tool permission on the agent endpoint and hands Claude a remote allow or deny, while Claude's own dialog stays open. `AskUserQuestion` opens a question form whose answers Claude gets as the call's `answers`. `ExitPlanMode` stays with the dialog. On Windows the hook answers with no decision. See [tool permissions](https://docs.cotal.ai/docs/claude-connector-reference/#tool-permissions). |
| `PostToolUse` | `^mcp__.+__cotal_(connect\|disconnect)$` | Plain sessions only: records or forgets which session opened a hosted connection. |
| `PostToolBatch` | all | Reports the calls its scope ran to that scope's tool permissions. Sets `working` again when the main agent's batch resolves after a prompt left the seat `waiting`. The main batch also retries delivery if the classic hook inbox is stalled. A subagent's batch leaves the status and the main inbox as they are. |
| `Notification` | `permission_prompt\|agent_needs_input\|elicitation_dialog` | Sets `waiting`. `permission_prompt` adds condition `approval`, and `agent_needs_input` adds `input`. |
| `SubagentStop` | all | Ends that subagent's turn for its tool permissions. |
| `Stop` | all | Ends the turn: acknowledges the role requests it was shown, ends the main agent's turn for its tool permissions, closes the run on the event plane, sets `idle`, and asks for a wake turn when held messages are waiting. |
| `StopFailure` | all | Same as `Stop`, but leaves the role requests to another agent of the role, closes the run with `RUN_ERROR` and sets a condition mapped from the error type. |
| `SessionEnd` | all | Closes every tool permission, gives the role requests of an open turn back to the queue and sets `offline`. |
