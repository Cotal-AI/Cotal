---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

The coding skills now separate a refused step, a step with an unknown outcome and a real hold, and say what to do in each case.

This note names what changed. The skills hold the full rules.

- **Confirmed refusal** (Unblock Work): fix the missing prerequisite, or authorize a reroute of work that has not started, within its existing scope. A reroute adds no access and does not get around a denied permission.
- **Unknown outcome** (Unblock Work): the retry rule is unchanged. Retry only on definitive nonexecution or documented server-side idempotent replay of the same key and payload; otherwise hold and record the outcome as unknown, and fence a second writer.
- **Actual hold** (Unblock Work): read its current source and scope. It stops the action it covers and whatever depends on it, no longer the whole lane. Production gates are holds.
- **Pickup** (Orchestrate Coding): count a lane as picked up only on evidence from the intended worker: its receipt, or its first expected step in the run. A sent assignment or accepted turn is not pickup. If pickup is not proven before the dispatch turn ends, it becomes the first checkpoint and the wake checks it.
- **Closing** (Orchestrate Coding): close a lane only with a terminal workflow outcome and the exact artifact or verdict, including the revision it covers.
- **Next wake** (Orchestrate Coding and Unblock Work): in any harness, read the wake back. It must be active and next fire in time for the checkpoint; an expired or disabled wake covers nothing. If coverage cannot be confirmed, record the gap and hand it to a named owner who can cover it.
- **Cleanup** (all 17 skills): the reminder is one paragraph with the same duties. Cleaning up anything else no longer needed now applies after finished work too, not only after a failure or cancellation.
