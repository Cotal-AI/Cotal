---
"@cotal-ai/owner-session": minor
---

When the agent's read-back list ends a refused turn, command or steer before the agent's own state reaches the session, the item now carries the agent's reason once it is read. A sent item has an optional `detail` that is `pending` while the one read is out, `loaded` when the agent's message replaces the generic text, `conflict` when the agent names another kind or code, and `unavailable` when the read failed or ran past the session's read deadline. The read is made once and never repeated, and the item keeps its id, kind, code and outcome throughout.
