---
"@cotal-ai/auth": patch
---

A managed agent now records who started it. A launch by a person records that person. A launch by an agent records that agent followed by its own start chain. A launch without a starter records an empty list. If the starting agent lacks a permanent ID or a recorded chain, the new agent’s chain stays unknown. The authority records the chain once. A readiness check flags live managed agents with unknown chains before access rules can be enabled.
