---
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
---

On a store that takes files directly, a download link now works for 30 seconds instead of 5 minutes, so an agent that lost the right to a file can't use an old link for long. A download asks for a new link when one ran out on the way.
