---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/owner-session": minor
---

Only you can read and answer the prompts of a Claude Code chat you connected yourself, and a Claude
plan now reaches Cloud as a card you can approve or send back. A personally connected conversation's
agent refuses `prompts`, `prompt` and `prompt-answer` from a grantee with `permission-denied`; an
agent Cotal launched still serves a grantee. The rule is chosen by the code path that builds the
agent, through the new `promptAnswerers` option of `openAgentEndpoint` and `MeshAgent`, never by the
wire. The transcript of such a chat still follows the space's event grants, and the docs say so.

`ExitPlanMode` opens a `plan` prompt with the plan Claude injected: approve allows the call with
Claude's own input as `updatedInput`, and keep planning denies it with the required note as Claude's
message. A `PostToolBatch` no longer settles any prompt, because a tool name and input cannot tell one
request from another, so the `batch` input of the Claude prompt module is removed: an answered prompt
settles `unconfirmed` and is never shown as withdrawn. The owner session gains `promptOutcomeLabel`,
which reads `withdrawn` as "closed without an answer", and keeps prompts that were open or sent when
the agent's process stopped in `promptsStopped`, with "The agent's process stopped. If Claude still
asks, answer in the terminal." in place of dropping them.
