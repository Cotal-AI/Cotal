---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

Starting an agent over a slow line to the broker no longer ends with a timeout while the agent comes up. `cotal spawn` and `cotal_spawn` now start their wait again when the start reports its registration and when it reports its launch. Before, every start failed this way at about 0.8 seconds of round trip.
