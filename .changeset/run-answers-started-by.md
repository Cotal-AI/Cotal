---
"@cotal-ai/manager": minor
"@cotal-ai/core": minor
---

`cotal run ps` rows and `run-status` now say who started each run, as `startedBy`. The field is the run admission's `caller`, its `owner`, `actor`, `uid` and issued `generation`, copied from the record and read from nothing else, and a Manager answers it only to a reader whose own broker-authenticated owner is that caller's owner. No other admitted member rides with it, and a run with no readable admission record carries none, so an absent field says nothing. Both output schemas are closed, so this is Manager contract revision 67, and who may call the two reads is unchanged.
