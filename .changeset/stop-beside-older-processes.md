---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

Stopping an agent on Windows works again when Windows gave the agent's program a number that an older process of the system still names as the one that started it. Cotal couldn't open that process, so it ended nothing and said that it didn't know the outcome, each time.
