---
"@cotal-ai/core": patch
---

Report a plugin-channel loss that sits behind the reader's own post. `recallChannel` decided whether
a channel had lost anything above the caller's saved position by comparing that position to the first
message of the UNFILTERED list, while the rows it returns are built a few statements later by
discarding the reader's own echoes, malformed envelopes and stored-origin headers. A discarded
message landing right above the watermark therefore satisfied the completeness test on behalf of a
window the caller never saw, and a peer's message evicted above it was reported as no loss at all.
The test now reads the first position the caller is actually given, and reports possibly-incomplete
when nothing above the watermark survived the filter. A new live-broker suite,
`pnpm smoke:plugin-channel-recall`, covers both directions.
