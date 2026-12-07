---
"@cotal-ai/core": patch
---

A membership watch now delivers again within a few seconds of a broker restart. The endpoint re-arms its membership watches when the transport reconnects, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. A reconnect that leaves the watch's consumer on the broker changes nothing. A re-arm that fails keeps the watch's current consumer and is retried until it succeeds or the watch or endpoint stops. A re-arm that keeps being refused, because the watcher's grant was revoked or the membership store is gone for good, is retried for the life of the endpoint and warned about once: the caller is not told that the watch ended. A consumer that a profile without the delete grant cannot delete is left to the broker's inactive threshold. Nothing on the wire changes.
