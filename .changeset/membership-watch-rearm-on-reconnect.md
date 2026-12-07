---
"@cotal-ai/core": patch
---

A membership watch now delivers again within a few seconds of a broker restart. The endpoint re-arms its membership watches when the transport reconnects, so it no longer waits for the JetStream client to miss two idle heartbeats and recreate its ordered consumer. A reconnect that leaves the watch's consumer on the broker changes nothing. A re-arm that fails keeps the watch's current consumer and is retried until it succeeds, the watch or endpoint stops, or the watch is closed: a refusal for want of a grant closes it at once, and a membership store that stays missing for 60 seconds closes it, in both cases through the `onClosed` callback of `watchMembership`. A consumer that a profile without the delete grant cannot delete is left to the broker's inactive threshold. Nothing on the wire changes.
