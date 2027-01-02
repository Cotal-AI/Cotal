---
"cotal-ai": patch
---

Cotal no longer goes back to the earlier version when the background service of a new one couldn't start only because another one already runs for the same daemon home, such as a `cotal daemon serve` in a terminal. Such a start isn't counted as a failed start. Two Windows accounts that share one npm folder no longer disturb each other's count: a service that has answered keeps its version.
