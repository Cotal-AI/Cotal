---
"@cotal-ai/seat": minor
"@cotal-ai/manager": minor
---

The Manager's connection to a custodial seat now claims the seat under protocol 2, so a Manager that lost a seat to its successor stops using it at once instead of writing to it. When the seat record names a space and Manager instance, `adoptSeat` says `hello` with them, claims the next generation before any other request, and sends `release` on a clean stop. A custodian that answers without a generation is protocol 1: nothing is claimed and `custody()` reports protocol 1. A refused claim or a `superseded` event fires `onSuperseded` once and refuses every later request, with no second claim. A custodian now closes a protocol 2 connection that has not claimed within five seconds of its `hello`. `CustodialPtyRuntime` takes an optional assignment and passes it to the launch.
