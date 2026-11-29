---
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

Start a local TLS broker with a DNS-only certificate by passing its locally resolving name in `cotal up --server`.
A single-host `tls://` address naming a DNS host now requires TLS on every client dial.
