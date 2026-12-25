---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

A first `cotal up` that is interrupted or times out no longer leaves a space that can never start. The records store used to get its delete protections in a second request. A start that ended before that request left the store without them, and every later `cotal up` stopped with "has a drifted shape". Each authority store now gets its protections in the request that creates it. A space that an earlier release already left this way is still refused.
