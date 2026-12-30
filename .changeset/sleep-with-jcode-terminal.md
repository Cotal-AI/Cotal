---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent with its terminal open can go to sleep. Until now `cotal sleep` refused it with "the Jcode terminal view is open", also when the agent was idle. The connector now closes the terminal, checks that no turn runs, and opens the terminal again after the wake or when the sleep is refused. An unread post that never starts a turn, for example on a quiet channel, no longer holds the sleep either.
