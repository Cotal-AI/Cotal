---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

A chat on a static mesh whose short-lived control credential ran out before the chat-open request could be sent now tries once more with a fresh credential. The credential's expiry is fixed when it is issued, so if it had passed before the credential's issuance recorded it, or before its connection to the broker opened, no chat-open request was sent. In either case the chat now discards it, issues one fresh credential under the same checks as the first, and sends the chat-open request once; an open issues at most two credentials. If the second one fails the same way, the chat says so: "The credential expired before this issuance recorded it. No chat-open request was sent." or "The connection did not open, and the credential has now expired. No chat-open request was sent." Any other failure keeps its own message, and a request that may already have reached the Manager is never sent again.
