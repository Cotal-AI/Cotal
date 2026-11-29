---
"@cotal-ai/auth": patch
---

Stop waiting for the next device-login poll when the approval code expires. Expiry guidance keeps the operator on the original login command instead of directing a custom-provider sign-in to the default account.
