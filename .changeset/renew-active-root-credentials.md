---
"@cotal-ai/auth": patch
---

Renew active managed agent and service root credentials in place before they expire.

Service renewal requires a current interactive grant for the service's owner. If you supply `mintConnectCredential` to `createIdpBridge`, return `{ credentialId, expiresAtMs }` so exchange can cap the bearer at the root expiry.
