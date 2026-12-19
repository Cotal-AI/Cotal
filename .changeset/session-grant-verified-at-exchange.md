---
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

On a user-auth space, the exchange now verifies a presented session grant against the signing anchors the serving Manager publishes in its service status, and takes the session's holder from the signed grant. A session row rewritten to name another owner no longer issues a bearer for a Manager that publishes anchors. Restart each Manager after updating. A Manager that has not restarted since updating publishes none and is still decided on the row alone. A later minor release removes the row-only path. A Manager now throws instead of signing a grant under a key whose anchor its status does not carry.
