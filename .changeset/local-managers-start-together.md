---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

Two Managers of one space that start at the same moment on one computer, as after a restart, both come up. One of them could stop with "a concurrent registration for endpoint "manager" took the governance slot first" or "holds the governance slot through its spec publication". Like a remote Manager, it now tries again for up to 15 seconds. The last try comes when that time ends, where a long random wait could end it early, and a remote Manager whose short start credential ends during the wait renews it and goes on. A registration whose connection ended before it took its turn, and that finds another one under way when it goes on, waits as well. It was refused with "the resumed registration no longer holds endpoint "manager" governance".
