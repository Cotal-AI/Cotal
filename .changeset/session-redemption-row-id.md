---
"@cotal-ai/auth": patch
---

Session redemption now refuses a ledger row that names another session than the key it is stored at. The exchange and the callout read the row at `session.<sessionId>` for the presented session and stamped the `sessionId` the row named, so a row rewritten to name another session gave its holder a `session-caller` bearer for that other session. Both now refuse such a row and stamp the presented `sessionId`. The SPEC states the rule with the `session-caller` view.
