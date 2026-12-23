---
"cotal-ai": patch
"@cotal-ai/manager": patch
---

A computer on a slow connection no longer drops out of its spaces because its Manager is restarted over and over. The background service stops a start that shows no progress for 90 seconds, but it did not recognise the Manager's progress lines, because each one starts with the time. So it stopped every start after 90 seconds, however far it had come, and the next one began again. It now counts those lines, and a start that keeps making progress is left to finish. A start that shows nothing new for 90 seconds is still stopped.
