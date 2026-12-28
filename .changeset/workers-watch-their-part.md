---
"@cotal-ai/workspace": patch
---

In Lead-run lanes, a worker now sets its own reminder for a long test or an answer it waits for, looks at the real result when it is due, and tells the lead at once if it failed or stays silent. Before, only leads and orchestrators were told to do this. The rules for leads and orchestrators now also say that neither of them can drop the check by someone outside the lane, and that a report which mentions an open question does not ask it again. Lead-run lanes has version 1.0.10.
