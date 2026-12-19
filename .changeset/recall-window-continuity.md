---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

Report a plugin-channel loss that falls inside a recalled window, not only at its head. The previous
change made `recallChannel` test the first position the caller is given; that test still looked only
at the head, so the same eviction was reported or hidden depending on where it fell. A message of the
channel's own, evicted between two messages the caller does receive, came back as no loss: the read
returned positions 2, 4 and 5 with 3 gone and answered `dropped: false`. The test now holds for the
whole window, which is intact only when the returned positions run from the caller's mark upward with
nothing missing.

The gap this reports is one it cannot attribute. A plugin channel shares one stream with every other
plugin channel in its space, so a missing position may be a sibling's message rather than a loss of
this channel's. Over-reporting was already the behaviour at the head and is the safe direction; the
unsafe one is answering `false` over a gap.

Because that makes a plugin channel report an unaccounted position on most reads, the one caller that
turns it into words now says it once per channel per focus episode instead of once per read. The
wording is unchanged, there is no exemption for plugin channels, and the mark is taken where the
warning is rendered rather than where the recall runs, so a programmatic `recallAmbient` cannot
consume a reader's only telling. `droppedChannels` itself stays complete for every caller.
