---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

Signing in again with `cotal login` now clears "Sign in required" on the running background service without a restart, once the provider accepts the new sign-in for the same account. A busy or failing sign-in provider during a space start no longer asks for a sign-in or a repair.
