---
"@cotal-ai/auth": patch
---

Stopping a sign-in replica no longer drops the connects it had already accepted. It leaves the queue first, answers what it holds, for at most two seconds, and then closes. Before, an agent whose connect was in progress at that moment waited for its own timeout and had to try again.
