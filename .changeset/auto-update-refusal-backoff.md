---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

An automatic update that is refused for a reason only a person can fix now backs off like a failed update instead of retrying every minute. Refusals such as a permission problem, an unreadable registry record or an unsupported setup count as failed attempts: the next attempt waits an hour, and after two failures for the same release automatic installation waits for a newer release or a manual update. Waits that can end by themselves, such as a workflow in progress or a hand-off under way, keep their one-minute retry and are not counted.
