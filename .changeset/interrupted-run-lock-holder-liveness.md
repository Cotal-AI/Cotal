---
"@cotal-ai/manager": patch
---

The Manager no longer loses a run from its list of runs to recover when the computer sleeps while two Managers update that list. A Manager waiting for the list's lock decided the other one had gone away by the age of its lock file on the wall clock, so after a sleep it deleted the lock of a Manager still writing, and one of the two changes was lost. It now removes the lock only when the process that holds it no longer runs, and its wait counts only the time it spent waiting.
