---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

`cotal update` works again in a local space with sign-in. Its own checks no longer use up the space's connect limit, which kept eight idle agents from going to sleep. It no longer fails with "the user-auth service … did not answer … (fetch failed)" while that service runs. When your grant has no `admin` scope, which the move of the agent host needs, it says so before it puts any agent to sleep. Before, it left them asleep.
