---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A space comes online on a connection where the sign-in service answers slowly. A Manager's start gave up when its sign-in proof took longer than 30 seconds, and the next start began again from nothing. It now waits up to 50 seconds. Any other request that asks for a proof still starts with the default of 30 seconds, and `COTAL_IDP_TIMEOUT_MS` still sets both.
