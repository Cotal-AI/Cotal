---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
---

A hosted run whose broker link drops while it reads its own journal around an effect now carries on once the link is back, instead of staying silent for as long as the outage lasts. The read of a run's journal waited on the broker's 15 second expiry with no client deadline of its own, so a link cut during it was never reported; it now ends with a timeout 5 seconds after the expiry, and the runtime reads the journal again when a read ends that way, both before an effect and after the effect records a binding, as it already does for pause reads. A read that fails for any other reason fails as before, and six reads in a row that go unanswered fail the step with L4026.
