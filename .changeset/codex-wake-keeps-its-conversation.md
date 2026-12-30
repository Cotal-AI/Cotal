---
"@cotal-ai/manager": patch
"cotal-ai": patch
---

`cotal wake` no longer starts an empty conversation for a Codex agent whose saved conversation is missing. The wake is refused before Codex starts, the reply says what is missing and what you can do, and the agent stays asleep with its messages kept.
