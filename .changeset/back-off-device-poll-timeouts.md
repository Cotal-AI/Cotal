---
"@cotal-ai/auth": patch
---

Double the device approval polling interval when a request times out without a response. Keep retries within the device code's lifetime and preserve the provider's own polling instructions.