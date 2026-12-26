---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

Changing an agent's skills handles five small cases better:

- A skill you choose and take off again before the agent could take it is no longer reported as still listed when the program has a skill of its own by that name.
- A change of a Claude Code agent's skills that Claude Code confirmed is no longer reported as failed when the folder of the earlier set cannot be removed, for example because a program on Windows has it open.
- An agent gets the templates of its Operating Model also when the guidance file of its role is blank.
- When you take the persona and the limits of a Hermes agent away, the profile it keeps for a continued conversation no longer holds the old text in `SOUL.md`.
- A skill package whose `plugin.json` has `"displayName": null` is refused, as it is for any other value that is not text.
