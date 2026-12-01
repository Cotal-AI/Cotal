---
"cotal-ai": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
"@cotal-ai/workspace": minor
---

Set a Manager's new-spawn slot limit from 1 to 120 with `cotal up --max-agents` or `cotal supervise --max-agents`, without limiting recovery of existing seats.
Keep the ceiling at 50 or below on a computer whose Cotal desktop app is older than this release, and update the app before raising it because older versions cannot list agents in a space that reports more than 50.
