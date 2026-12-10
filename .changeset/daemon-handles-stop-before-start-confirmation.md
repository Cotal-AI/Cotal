---
"cotal-ai": patch
---

A machine daemon that is stopped right after it reports ready now closes and exits cleanly, instead of being killed by the signal before it cleans up. The daemon installed its stop handling only after it had printed its ready line and waited for its start confirmation, so a stop in that gap left the endpoint and lifetime lock behind. The handling now starts before the ready notice, and a stop during the confirmation ends the wait without confirming that start. The start is not counted as a failed one, so the next launch does not go back to the previous release.
