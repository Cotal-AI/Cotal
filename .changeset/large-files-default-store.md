---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
---

The store that Cotal comes with now takes files over 256 MiB. The delivery daemon writes such an upload to the store as it arrives, so it no longer has to hold the whole file in memory. An upload that is never finished is cleaned up. Files of up to 256 MiB are stored as before.
