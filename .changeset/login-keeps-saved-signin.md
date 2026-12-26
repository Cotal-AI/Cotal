---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

`cotal login` now says that the sign-in was saved when only the refresh of the account's spaces failed, for example because the provider's space list answered 503 or another `cotal` command was refreshing it. It gives the reason, exits 4 instead of 1, and names `cotal sync` as the next step, which needs no new approval.
