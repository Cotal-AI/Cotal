---
"@cotal-ai/seat": minor
---

A seat custodian now accepts one controller at a time, so a stopped Manager can no longer send input to an agent after another Manager has taken it over. A controller names the seat, its space and its Manager instance in `hello`, then claims the next generation with `claim`, and gives it up with `release`. A claim is refused while the current holder's process still runs. Once a claim is granted, every other connection is closed with a `superseded` event, and any request from a connection that does not hold the current generation is refused. `launchSeat` takes an optional `space` and `managerInstanceId` and writes them to the seat record. A Manager that speaks protocol 1 keeps working until the first claim. `PROTOCOL_VERSION` is now 2.
