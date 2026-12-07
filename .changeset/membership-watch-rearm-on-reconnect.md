---
"@cotal-ai/core": patch
---

A membership watch now delivers again within about a second of a broker restart instead of after about 60 seconds. The endpoint re-arms its membership watches when the transport reconnects, the way it already re-arms presence, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. A re-arm that fails because the membership bucket is not back yet keeps the watch's current consumer and is retried until it succeeds or the watch or endpoint stops. Nothing on the wire changes.
