---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

The auth service now stops instead of staying up with a broker connection it can no longer use. Its standing authority connections reconnect without limit, but the broker client still closes one after repeated authorization errors, and the service then kept answering `/health` while every mint failed with "closed connection". When the mint writer, remote-manager issuer, barrier, service callout writer, display-label or auth-admin connection ends closed, the plane fences as it does when a scanner connection is lost: requests refuse as unavailable, a single-space service exits non-zero and a hosted lane closes. Service host discovery keeps its existing closed state.
