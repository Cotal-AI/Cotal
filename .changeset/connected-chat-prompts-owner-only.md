---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/owner-session": minor
"cotal-ai": minor
---

On a signed-in space, only you can read and answer the prompts of a chat you connected yourself, on
every harness, and a Claude plan now reaches Cloud as a card you can approve or send back. A personally connected
conversation's agent refuses `prompts`, `prompt` and `prompt-answer` from a grantee with
`permission-denied`; an agent Cotal launched still serves a grantee. The rule is chosen by the code
path that builds the agent, never by the wire: the new `promptAnswerers` option of
`openAgentEndpoint` and `MeshAgent`, which `personalAgentOptions()` sets for the Codex, OpenCode,
Hermes and Pi gateway, the Claude Code `cotal_connect` host and the MCP-only host. The transcript of such a chat still follows the space's event grants, and the docs say so.

`ExitPlanMode` opens a `plan` prompt with the plan Claude injected: approve allows the call with
Claude's own input as `updatedInput`, and keep planning denies it with the required note as Claude's
message. A `PostToolBatch` no longer settles any prompt, because a tool name and input cannot tell one
request from another, so the `batch` input of the Claude prompt module is removed: an answered prompt
settles `unconfirmed` and is never shown as withdrawn. A plan card is offered only while Cotal's
command mod is connected, which needs Claude Code 2.1.330 or later; the version comes from the mod's
hello and must be an exact release. Without it, the plan stays with Claude's dialog. The owner session
gains `promptOutcomeLabel`, whose words say only what each outcome carries (`withdrawn` reads
"Closed with no answer from Cotal."), and keeps prompts that were open or sent when it lost the
agent's prompts in `promptsUnreachable`, each following every later state seen for it:
"can't be reached right now" after a presence gap or an `unavailable` answer, and "was restarted"
once presence shows another runtime. Neither claims a process exited. Owner-only holds where the mesh
authenticates callers; on an open mesh the authority word is self-asserted. A linked Keep planning
note is counted in code points, as the desk counts it, so a note the desk accepts is no longer cut off
by the hook's own length check.
