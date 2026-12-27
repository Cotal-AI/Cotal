---
"@cotal-ai/workspace": patch
---

When an agent file names a skill package in a version that the library doesn't have, the refusal now also says what to do: leave the version out to use the newest one. The docs say that an update replaces Cotal's own packages, so an exact older version stops working for new agents.
