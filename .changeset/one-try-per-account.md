---
"cotal-ai": patch
---

When a space's Manager can't start, the background service tries again after 30 seconds, also when two accounts signed in on this computer list the same space. Before, each account's list ended the other one's wait, and the service tried twice every five seconds. Its log line now names the reason.
