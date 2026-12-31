---
"@cotal-ai/manager": patch
---

An agent that stopped with its computer stays asleep when the space's sign-in service has no record of it,
for example after the service was restored from a backup. Its Manager used to delete the agent's record, and
nothing could wake it again. `cotal wake` now says that the space does not know the agent.
