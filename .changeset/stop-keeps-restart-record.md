---
"@cotal-ai/manager": patch
---

An agent with a restart policy survives a manager that is stopped while it brings agents back. When a manager starts after a crash, it restarts the agents the crashed one left. If it was stopped at that moment, it refused the restart it was working on and also dropped that agent's restart record, so the next manager ended the agent instead of restarting it. The record is kept now.
