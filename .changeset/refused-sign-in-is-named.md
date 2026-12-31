---
"@cotal-ai/core": patch
---

An agent that can no longer sign in is told so. Once the broker has refused its sign-in, or the auth
service has answered its renewal without a new one, each call says that, and that the agent or its
access may have been removed. Until now every call said "reconnecting - try again shortly", also for an
agent that was removed for good. A broker that is away is still answered that way.
