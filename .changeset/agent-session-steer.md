---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/owner-session": minor
"@cotal-ai/workspace": minor
---

An owner can send words to an OpenCode agent's session while it works, and they join its turn at the next step. Agent endpoint revision 17 adds the owner-only `session-steer` command, which hands the words to the harness once and answers at the first native signal (`queued`, `inserted`, `turn-started` or `handed-over`), or says the outcome is not known. A key replays its answer for at least 15 minutes and is never sent twice. Presence gains `sessionSteer`. OpenCode serves it on published releases 2.1.2 to 2.6.5 of the binary the seat launched. OwnerSession gains `sessionSteer` and the labels a page shows, and repeats a key only on the process it first went to.
