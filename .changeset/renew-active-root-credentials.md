---
"@cotal-ai/auth": minor
---

Renew active managed agent and service root credentials in place before they expire.

Service renewal requires a current interactive grant for the service's owner. The `createIdpBridge` mint hook accepts `{ credentialId, expiresAtMs }` to cap the bearer at the root expiry. Existing hooks returning only the credential ID still work.
