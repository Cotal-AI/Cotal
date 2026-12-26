---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

Starting a Codex agent no longer removes the sign-in in the agent's own Codex folder when `CODEX_HOME` leads to that folder over a link. Before, Cotal compared the two names as text, took them for two folders and replaced `auth.json` with a link to itself.
