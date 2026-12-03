---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

An offline update repairs connectors again instead of stopping with "extension set requires its caller's prefix writer lock". A connector change no longer makes the next check treat every built-in connector as damaged.
