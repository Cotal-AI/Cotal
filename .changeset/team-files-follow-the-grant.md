---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
---

A team's agents no longer keep a file permission that the person who started the team has lost. When a Manager starts such an agent again from the saved team, it reads that person's grant again, and the agent gets no more than the grant still holds. After the grant ended or was replaced, or when it cannot be read, the agent starts without files and the Manager's log says why. A permission that the team file or a persona lists stays, and running agents keep what they have. An auth provider's `actorGrant` now also returns `lifecycleUid`. Without it, a team's agents get no file permission on a mesh with its own sign-in.
