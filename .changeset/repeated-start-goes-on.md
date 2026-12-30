---
"@cotal-ai/auth": patch
---

An agent whose start got no answer from the space's sign-in service starts when you start it again the same way. This does not yet cover a start on a connection that takes access changes live; there a repeat is still refused. Until now a repeat under a new start was refused with `The enrollment does not match the admitted child handoff`, although the error said to repeat it, and the name could not be used on that Manager. An enrollment that names a start request of another owner is refused before it takes that request, so the request can still enroll its own agent.
