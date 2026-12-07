---
"@cotal-ai/core": patch
---

A membership watch now delivers again within about a second of a broker restart instead of after about 60 seconds. The endpoint re-arms its membership watches when the transport reconnects, the way it already re-arms presence, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. Nothing on the wire changes.
