---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/owner-session": minor
"cotal-ai": minor
---

On a signed-in space, only you can read and answer the prompts of a chat you connected yourself, on
every harness, and a Claude plan reaches Cloud as a card you can approve or send back when Cotal's
command mod is connected at the moment Claude asks (Claude Code 2.1.330 or later). A personally
connected conversation's agent refuses `prompts`, `prompt` and `prompt-answer` from a grantee with
`permission-denied`; an agent Cotal launched still serves a grantee. The rule is chosen by the code
path that builds the agent, never by the wire: the new `promptAnswerers` option of
`openAgentEndpoint` and `MeshAgent`, which `personalAgentOptions()` sets for the Codex, OpenCode,
Hermes and Pi gateway, the Claude Code `cotal_connect` host and the MCP-only host. The transcript of
such a chat still follows the space's event grants, and the docs say so. Owner-only holds where the
mesh authenticates callers; on an open mesh the authority word is self-asserted.

`ExitPlanMode` opens a `plan` prompt with the plan Claude injected: approve allows the call with
Claude's own input as `updatedInput`, and keep planning denies it with the required note as Claude's
message. The card opens when the command mod is connected at the moment Claude asks; the command
feed and the plan card read the mod's reported version with one parser that accepts only an exact
release at or above 2.1.330. A card already open stays answerable while Claude's request is waiting,
also if the mod disconnects. When no card opens, Cotal makes no decision on the plan and Claude handles
it as it would without Cotal. A handoff receipt proves neither that Claude left plan mode nor that the
plan ran.

A `PostToolBatch` no longer settles any prompt, because a tool name and input cannot tell one
request from another, so the `batch` input of the Claude prompt module is removed: an answered prompt
settles `unconfirmed` and is never shown as withdrawn.

A reader receives:
- `promptOutcomeLabel(state)`, whose words say only what each outcome carries (`withdrawn` reads
  "Closed with no answer from Cotal.");
- `SessionState.promptsUnreachable`: the prompts that were open or sent when the session lost the
  agent's prompts. Every later valid reply from their own runtime updates them. Their `why` is
  `unreachable` after a presence gap or an `unavailable` answer, and `replaced` once presence shows
  another runtime ("Cotal's connection to this agent was replaced."). Neither claims a restart or an
  exit;
- `SessionState.promptsClosed`: the prompts whose outcome the session knows, with their outcome words,
  so a known outcome is never hidden;
- an `answer()` receipt whose `current` is filled only while presence still shows the runtime that
  answered.

A linked Keep planning note is counted in code points, as the desk counts it, so a note the desk
accepts is no longer cut off by the hook's own length check.

Migration for readers of `@cotal-ai/owner-session` built on an earlier snapshot of this change: the
exported `PROMPT_STOPPED_LABEL` is removed, and the kept row's `why: "stopped"` is now `"replaced"`.
Use `PROMPT_REPLACED_LABEL` for the label, and test `why === "replaced"`. The field is
`promptsUnreachable` (not `promptsStopped`), and `stopped()` on `PromptList` is `unreachable()`.
