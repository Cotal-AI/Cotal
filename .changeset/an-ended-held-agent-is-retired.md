---
"@cotal-ai/manager": patch
---

In a space with sign-in, an agent that you ended with `cotal manager seats --stop-held` is retired by the next start of its Manager again. In 0.254.0 the start said so but left the agent's sign-in, its files and its record in place. An agent that went on running because its sleep, or the stop before an update, did not complete is taken back by the next start again. In 0.254.0 that start ended the agent's program.
