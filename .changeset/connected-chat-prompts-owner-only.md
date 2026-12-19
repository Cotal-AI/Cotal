---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/owner-session": minor
"cotal-ai": minor
---

Only you can read and answer the prompts of a chat you connected yourself, on every harness, and a
Claude plan now reaches Cloud as a card you can approve or send back. A personally connected
conversation's agent refuses `prompts`, `prompt` and `prompt-answer` from a grantee with
`permission-denied`; an agent Cotal launched still serves a grantee. The rule is chosen by the code
path that builds the agent, never by the wire: the new `promptAnswerers` option of
`openAgentEndpoint` and `MeshAgent`, which `personalAgentOptions()` sets for the Codex, OpenCode,
Hermes and Pi gateway, the Claude Code `cotal_connect` host and the MCP-only host. The transcript of such a chat still follows the space's event grants, and the docs say so.

`ExitPlanMode` opens a `plan` prompt with the plan Claude injected: approve allows the call with
Claude's own input as `updatedInput`, and keep planning denies it with the required note as Claude's
message. A `PostToolBatch` no longer settles any prompt, because a tool name and input cannot tell one
request from another, so the `batch` input of the Claude prompt module is removed: an answered prompt
settles `unconfirmed` and is never shown as withdrawn. A plan card needs Claude Code 2.1.285 or later;
below it, or when the version is not known, the plan stays with Claude's dialog. The owner session
gains `promptOutcomeLabel`, whose words say only what each outcome carries (`withdrawn` reads
"Closed with no answer from Cotal."), and keeps prompts that were open or sent when it lost the
agent's prompts in `promptsUnreachable`: "can't be reached right now" after a presence gap or an
`unavailable` answer, and "process stopped" only once presence shows another runtime. Owner-only holds
where the mesh authenticates callers; on an open mesh the authority word is self-asserted. A linked
Keep planning note is counted in code points, as the desk counts it, so a note the desk accepts always
reaches Claude.
