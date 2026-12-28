---
"@cotal-ai/cli": minor
---

An agent in a team file gets the file permission of the person who starts the team, when neither the team file nor its persona names `capabilities`, or when the team file includes the permissions of a persona that has `fileAccess: starter`. Before, it got none. Write `capabilities: []` for an agent to start it without. Agents that already run keep what they have and do not become stale.
