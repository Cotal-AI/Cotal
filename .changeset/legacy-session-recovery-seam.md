---
"@cotal-ai/core": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/manager": patch
---

A Codex agent preserved before its session pointer was recorded resumes its existing conversation when one rollout in the agent's own Codex folder matches the agent's working folder and was written after the agent's recorded start. An OpenCode agent preserved before its session pointer was recorded copies its database files into a new per-lifecycle store after source exit is proved and resumes when one session matches in its event log or copied store. With none, more than one, or a check failure, Codex and OpenCode agents are not resumed and the refusal names the cause. A Claude Code agent preserved before its session pointer was recorded resumes its existing conversation when one session matches in Cotal's own events log for that seat, and resumes in a new conversation while logging the cause when none matches. `@cotal-ai/core` exports `namedSeatHomeDir`, the folder a named agent's private home is kept under.
