---
"@cotal-ai/core": minor
"@cotal-ai/cli": minor
---

Cotal works with nats-server 2.16, which changes the subject of message acknowledgements by default. `cotal up` tells a 2.16 broker to keep the form that Cotal's credentials allow. A `nats-server` on PATH from 2.17 on is refused with the reason, because NATS removes that setting there.
