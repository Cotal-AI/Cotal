---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

When an agent's name is still reserved after its despawn, a refused spawn now quotes the latest attempt to free it, and the manager logs why that attempt failed. Before, an attempt that failed before it reached the sign-in service left no trace, and the refusal kept quoting the first attempt's error.
