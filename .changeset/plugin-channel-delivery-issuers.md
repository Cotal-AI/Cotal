---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/cli": minor
---

`cotal up` now issues the delivery credential in the shape the space's plugin channel record asks for, so on a switched-on space it carries the plugin channel stream rows. A record that cannot be read stops the mint and keeps the current credential.

The read uses a new `delivery-mode-reader` profile that lives at most 60 seconds and is never stored. For at most 60 seconds this credential can read any key of the space's records bucket.
