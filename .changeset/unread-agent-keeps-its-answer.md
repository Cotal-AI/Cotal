---
"@cotal-ai/manager": patch
---

An agent of a workflow keeps its answer when a restarted Manager could not read that agent's record on the first try. The Manager reads the record again later, but until then it told the agent for good that its lifecycle was retired. It now says that it is still taking the agent over, and the agent sends its answer again.
