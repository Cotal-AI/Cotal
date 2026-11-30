---
"cotal-ai": patch
---

On a busy Windows computer, `cotal daemon install` and `cotal daemon setup` now still refuse a shell home that the background service cannot see, instead of sometimes registering the service anyway. The account read now has 15 seconds to finish rather than 2, and `NODE_DEBUG=cotal` prints why the check made no decision when the read gives no answer.
