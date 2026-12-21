---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

The coding skills now separate a refused step, a step with an unknown outcome and a real hold, and say what to do in each case.

- After a confirmed refusal, an agent fixes the missing prerequisite, or authorizes a reroute of work that has not started, within its existing scope and access. An unknown outcome is still reconciled before any retry.
- A hold now stops only the action it covers and work that depends on it, not the whole lane. The agent checks the hold's current source and scope first. Production gates count as holds.
- A lead counts work as picked up only on evidence from the intended worker. If that is still missing when the lead's turn ends, it becomes the first checkpoint.
- A lead closes work only with the exact artifact or verdict and the revision it covers.
- In any harness, an agent reads its next wake back and checks that it is active and will fire in time for the checkpoint. If that cannot be confirmed, the gap goes to a named owner.
- The cleanup reminder in all 17 skills is one paragraph with the same duties. Clearing anything else no longer needed now applies after finished work too, not only after a failure or cancellation.
