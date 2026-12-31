---
"@cotal-ai/manager": patch
---

An agent of a workflow can answer its step while a restarted Manager is still taking the agent over. The Manager starts to serve such answers before it has taken every running agent back. It then told the agent for good that its lifecycle was retired, so the answer was lost and the run waited until the step's deadline. It now says that it is still taking the agent over, and the agent keeps its answer and sends it again.
