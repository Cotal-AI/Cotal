---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

Foreground stack supervision now restores delivery safely before auth when either member exits unexpectedly.

Delivery relaunches no longer spend retries on an expiring predecessor lease, and configured served endpoints are bound before auth can recover.
