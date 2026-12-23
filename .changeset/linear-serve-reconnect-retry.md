---
"@cotal-ai/linear": patch
---

`cotal linear serve` on a space with user sign-in no longer stops when it reconnects and the space cannot confirm it as ready at that moment. It prints the reason, keeps serving and tries again every 2 seconds. It still stops when the space denies the service, and the error now names the reason.
