---
"@cotal-ai/manager": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/pi": minor
---

A once task that fails `delivery-unconfirmed` now says why: the result the spawner reads with `goal-result` carries the seat's reason as `detail`, such as `Pi turn ended with error (No API key for provider: google)`. A seat sends that reason with `turn-unconfirmed`, which takes an optional `detail` of up to 4096 characters, and the Pi connector sends the cause of the hold that gave up on the task: Pi's turn error, a rejected dispatch, or a batch Pi never started. Seats of other harnesses report as before, with no `detail`. This changes the Manager contract to revision 66.
