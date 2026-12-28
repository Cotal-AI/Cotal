---
"@cotal-ai/auth": patch
---

Add a read-only `readChatRights` for trusted embedding hosts. It reports whether one chat holds a capability, can read a channel, and whether its observed broker read list is covered by its current grant, without exposing names or accepting holder proof.
