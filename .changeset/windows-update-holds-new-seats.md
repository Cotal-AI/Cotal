---
"cotal-ai": minor
"@cotal-ai/manager": minor
---

On Windows, an update that keeps your running agents going no longer lets a new agent start in their Manager until the update finishes.

The background service asks each hosted Manager to hold new seats, all at once, before it stops. A Manager that cannot is named and the update keeps today's refusal. The next service releases the hold when it adopts the Managers. If setup stops partway, a new agent is refused with a sentence that says the update didn't finish and to run the installer again.
