---
"@cotal-ai/manager": patch
---

An agent of a workflow keeps its answer when a restarted Manager finds that agent's process running but can't use its record, because the record is damaged or a newer Cotal version wrote it. The Manager told the agent for good that its lifecycle was retired. It now says that it is still taking the agent over, so the answer is not lost while the record is put right, up to the deadline of the turn.
