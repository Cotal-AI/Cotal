---
"@cotal-ai/core": minor
---

A new `delivery-mode-reader` profile reads a space's plugin channel record before a delivery credential is minted. It holds `MSG.GET` on the records stream and its own inbox, and the mint refuses a lifetime above 60 seconds. For at most 60 seconds this credential can read any key of the space's records bucket.
