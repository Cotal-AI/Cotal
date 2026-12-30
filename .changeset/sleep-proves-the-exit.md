---
"@cotal-ai/manager": patch
---

When a Manager ended while it put an agent to sleep, the next one took the agent for asleep although its process could still run. A wake then started a second process, and a stop answered that the agent was stopped. Both now check first that the process has exited, and while it runs, the refusal names it and its computer. `cotal stop` shows that refusal; before, it reported a malformed reply. This concerns runtimes whose processes outlive the Manager.
