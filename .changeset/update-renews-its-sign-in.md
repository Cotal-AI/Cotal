---
"@cotal-ai/cli": patch
---

`cotal update` can move an agent host from an older version when an agent works for more than five minutes. The update waits up to ten minutes until every agent is idle, but its sign-in for that wait lasted only five. Then the message server refused it, and the agent host stayed on its old version.
