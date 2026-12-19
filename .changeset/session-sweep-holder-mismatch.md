---
"@cotal-ai/auth": patch
---

The session-connection sweep now evicts a connection whose session row was rewritten to name another holder or session. It used to drop the connection's receipt and leave the connection open. The eviction targets come from the receipt alone, and the receipt is removed only after the eviction is verified.
