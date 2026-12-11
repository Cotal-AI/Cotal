---
"@cotal-ai/seat": minor
"@cotal-ai/manager": minor
---

A custodial seat now reports how its startup ended, so the Manager can check a Claude Code seat's startup the same way whether the seat runs in its own process or under a custodian. The custodian sends its startup watch outcome in the `hello` reply and as a `startup` event when the watch ends, and `startupOutcome()` on `SeatClient` and the seat handle returns it. A successor that adopts the seat reads the settled outcome at once. A custodian of an earlier release sends no outcome, and the client reports `pending`. `launchSeat` now carries the spec's `confirmNotice` to the custodian, and the custodial pty runtime declares `reportsStartupOutcome`.
