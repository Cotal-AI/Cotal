---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
---

A workflow turn keeps waiting for its agent through a broker restart or a network break. After any restart of the broker it failed with L4000 "stream not found", because the agents' presence is missing until the space is set up again. After about 40 seconds without a connection it failed with L4026. The agent went on working, and its answer was refused. A `sleep`, a `checkpoint` and an `ask` wait out a break the same way. Each still ends at its own deadline.
