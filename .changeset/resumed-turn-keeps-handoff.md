---
"@cotal-ai/runtime": patch
---

Go on with a workflow run whose host stopped right after a Manager had accepted a turn that another agent handed over. The turn was submitted again without the handoff, and the Manager refused it as a different submission. An `ask` that is cancelled while its deadline passes now ends as cancelled, and the agent is no longer asked.
