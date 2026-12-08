---
"@cotal-ai/auth": patch
---

Signing in, refreshing a sign-in proof and retiring an actor's lifecycle no longer follow redirects from the provider or the auth service. A redirect from the provider's token or device routes stops the request and names the status and the address it was given, and so does one from the retirement request, which reports its outcome as unknown. Every other answer is handled as before.
