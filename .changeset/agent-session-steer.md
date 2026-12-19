---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/owner-session": minor
"@cotal-ai/workspace": minor
---

An owner can send words to an OpenCode agent's session while it works. OpenCode decides whether the running turn or the next one takes them. Agent endpoint revision 17 adds the owner-only `session-steer` command, which hands the words to the harness once and answers at the first native signal (`queued`, `inserted`, `turn-started` or `handed-over`), or says the outcome is not known. A key replays its answer for at least 15 minutes, and its words go to the agent at most once while the agent keeps that record; a reclaimed key is a new send. Presence gains `sessionSteer`. OpenCode serves it on published releases 2.1.2 to 2.6.5 of the binary the seat launched. OwnerSession gains `sessionSteer` and the labels a page shows, and repeats a key only for a send whose outcome is not known, on the process it first went to.
