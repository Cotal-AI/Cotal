---
"cotal-ai": patch
---

Turning a space off doesn't ask you a second time when the agents it named have ended since. If you agreed that agents stop and none is running any more, the space goes off at once, and `cotal daemon service-disconnect` says that there was no agent to stop. A new agent still makes it ask again, and so does a list that can't be read.
