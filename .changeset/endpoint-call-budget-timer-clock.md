---
"@cotal-ai/core": patch
---

A call answered by whichever instance of an endpoint is free no longer discards a valid reply that arrives after the computer slept. The call measured its remaining time on the wall clock, which jumps by the whole sleep, while its own deadline timer had let the reply through; it now measures that time on the same clock as the timer, so the reply is checked and returned.
