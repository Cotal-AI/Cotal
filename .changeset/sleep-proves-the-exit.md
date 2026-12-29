---
"@cotal-ai/manager": patch
---

When a Manager ended while it put an agent to sleep, the next one took the agent for asleep although its process could still run. A wake then started a second process, and a stop answered that the agent was stopped. Both now check first that the process has exited. This concerns runtimes whose processes outlive the Manager.
