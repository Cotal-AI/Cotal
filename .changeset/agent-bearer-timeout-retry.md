---
"@cotal-ai/auth": patch
---

A seat's sign-in exchange survives the auth service holding its first request for about 15 seconds, for example while a backend restarts. `cotal agent-bearer` sends the same request once more to the same address when the first attempt times out, after a pause of one to two seconds, or when it is answered 503 with a `Retry-After` of 1 to 10 whole seconds, after that pause. That is one retry in all, and the two attempts and the pause take at most 28 seconds, inside the 30 seconds its callers allow. A refused connection, any other answer, including a rate limit, a 502 and a 503 without a usable `Retry-After`, and a malformed answer still fail on the first attempt as before.
