---
"@cotal-ai/connector-core": patch
---

An agent that reports the result of a workflow turn the run has already ended is told how it ended. The refusal said only "already settled by the run", also when the run had been cancelled or had failed long before the turn's deadline. It now says that the run withdrew the turn, that the turn already has a result on record, or names its final state.
