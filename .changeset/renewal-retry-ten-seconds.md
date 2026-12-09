---
"@cotal-ai/core": patch
---

A signed-in agent whose bearer renewal fails now retries at most ten seconds apart for the first five minutes of the failure, so it reconnects within seconds of the auth service coming back instead of up to a minute later. The retry wait still starts at about five seconds and doubles, and a run of failures that lasts over five minutes backs off to a minute as before. A wait named by the service still wins, and what a successful or a refused renewal does is unchanged.
