---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent with a terminal stays online when its Jcode server dies. The connector reconnected to the session, but the terminal then took the session over from it, and the agent went offline about two seconds later. The terminal is now stopped and started again with the server.
