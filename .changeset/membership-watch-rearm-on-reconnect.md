---
"@cotal-ai/core": patch
---

A membership watch now delivers again within about a second of a broker restart instead of after about 60 seconds. The endpoint re-arms its membership watches when the transport reconnects, the way it already re-arms presence, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. A reconnect that leaves the watch's consumer on the broker changes nothing. A re-arm that fails, because the membership bucket is not back yet or for any other reason, keeps the watch's current consumer and is retried until it succeeds or the watch or endpoint stops, and no failed attempt leaves a consumer behind on the broker. Nothing on the wire changes.
