---
"@cotal-ai/core": patch
---

Reading one channel's history with an agent credential, or as a signed-in user, reads a busy channel from its tail. It used to deliver every retained message to keep the newest page, so `cotal history <channel>` timed out on a channel with a few thousand messages across a slow link, whatever `--limit` said. A channel that the measured round trip shows can be read whole in under a second is still read whole.
