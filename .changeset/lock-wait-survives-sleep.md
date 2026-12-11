---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

A command waiting for a lock, an update or the background service no longer gives up at once when the computer wakes from sleep. Lock waits, the wait for another command to finish changing the installation, the extension and update waits, and the background service's recovery waits now count only the time they spent waiting, so a computer that slept, a stopped process or a clock change no longer uses up the wait, and the command checks again before it reports that another process is in the way.
