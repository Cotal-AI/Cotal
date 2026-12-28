---
"@cotal-ai/core": minor
"@cotal-ai/delivery": minor
---

The store that Cotal comes with now takes files over 256 MiB. The delivery daemon writes such an upload to the store as it arrives, so it no longer has to hold the whole file in memory. An upload that is never finished is cleaned up. The daemon now holds at most 256 MiB of uploads in memory for all agents together, and what does not fit goes to the store as it arrives. Before you go back to an earlier release, save such files elsewhere: it cannot open them, and its cleanup removes them.
