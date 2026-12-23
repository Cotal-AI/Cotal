---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A computer on a slow connection reconnects to its space sooner, for example just after it wakes from sleep. At each start the Manager reads every credential row it has kept, and it said nothing while it read. The background service took a slow read for a hung start and stopped it after 90 seconds, so the next start began the read again. The Manager now reports how many rows it has read, and the background service lets a read that keeps moving finish. A read that receives nothing for 90 seconds is still stopped.
