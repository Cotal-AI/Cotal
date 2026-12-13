---
"cotal-ai": patch
"@cotal-ai/cli": patch
---
Interrupting or stopping the release archive check confirms the stop and removes its private cache when the last listing of the check's process group is empty. When the start token of a listed process cannot be read, the group is listed again, up to three times, and only the last listing counts: a process that exited in between is gone from it, and one that is still listed keeps the stop unconfirmed.
