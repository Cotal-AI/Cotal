---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

The list of who started an agent, which is stored on the agent's row, is now checked by one shared rule instead of two copies. For these stored rows, what is accepted and what is refused stays the same. `parseAgentStartChain` in `@cotal-ai/core` now also takes `undefined` as the agent ID, for a row that records none.
