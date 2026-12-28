---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/cli": minor
"@cotal-ai/manager": minor
---

An agent in a team file gets the file permission of the person who starts the team, when neither the team file nor its persona names `capabilities`, or when the team file includes the permissions of a persona that has `fileAccess: starter` beside a list that is not empty and lists no `capabilities` for that agent itself. Before, it got none. Write `capabilities: []` for an agent to start it without. Agents that already run keep what they have and do not become stale. An auth provider's `actorGrant` now says in `kind` whether the row is a person's own or a managed agent's, and only a person's own row hands on files.
