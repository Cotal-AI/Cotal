---
"@cotal-ai/cli": patch
---

`cotal update` no longer reports an interrupted move when the new Manager needs more than five minutes to bring the agents back, which it does one after the other. The update signs in again on the way.
