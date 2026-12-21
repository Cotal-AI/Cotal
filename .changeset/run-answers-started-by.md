---
"@cotal-ai/manager": minor
"@cotal-ai/runtime": minor
"@cotal-ai/core": minor
---

`cotal run ps` rows, the rows of a diagnostic inventory page and `run-status` now say who started each run, as `startedBy`. The field is the run admission's `caller`, its `owner`, `actor`, `uid` and issued `generation`, copied from the record and read from nothing else, and a Manager answers it only to a reader whose own broker-authenticated owner is that caller's owner. No other admitted member rides with it, and a run with no readable admission record carries none, so an absent field says nothing. A paged answer counts the field as it measures what fits: a page holds the rows that fit with it, and a single row that cannot fit with it is refused `resource-exhausted`, as a row that cannot fit without it already is. Every one of those output shapes is closed, so this is Manager contract revision 67, and who may call the two reads is unchanged.
