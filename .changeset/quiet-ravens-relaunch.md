---
"@cotal-ai/cli": patch
---

Foreground stack supervision now restarts delivery before auth when either member exits unexpectedly.

Each member keeps an independent backoff and attempt cap, and auth waits for readiness bound to the replacement delivery process.
