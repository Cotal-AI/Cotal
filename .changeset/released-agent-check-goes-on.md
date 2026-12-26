---
"@cotal-ai/manager": patch
---

A Manager that starts again takes back the agents it left running. When it could not read one of their records, or the folder that holds them, it did not look again until its next start, and the agent ran on without appearing in the list. It now tries again after a growing pause of up to five minutes, and says the same error once.
