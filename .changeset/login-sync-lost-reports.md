---
"@cotal-ai/auth": patch
---

When `cotal login` switches accounts and the refresh of the new account's spaces fails, it now still names each credential file of the previous account that it could not delete. `cotal sync` no longer stops with "Cannot read properties of undefined" when an account is signed out while another one is refreshed. It goes on with the accounts that are left.
