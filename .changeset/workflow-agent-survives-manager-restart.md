---
"@cotal-ai/manager": patch
---

A restarted Manager takes over the agents that a workflow started. In a space with a central sign-in service, the Manager recorded the run as such an agent's starter, while the service stores who started the run. Since 0.241.0 it compares the two before it takes an agent over, so the agent kept running without a Manager and its step could not end. The same check stands before sleep, wake, a start after `cotal down` and a restart after a crash. An agent that the Manager starts by itself was recorded without a starter and failed the same way. Agents that an earlier version recorded are taken over too, also when they already run without a Manager. A take-over that fails prints its reason once.
