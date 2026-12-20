---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/owner-session": minor
"@cotal-ai/workspace": minor
---

An owner can send words to an OpenCode agent's session while it works. OpenCode decides whether the running turn or the next one takes them. Agent endpoint revision 18 adds the owner-only `session-steer` command, which hands the words to the harness once and answers at the first native signal (`queued`, `inserted`, `turn-started` or `handed-over`), or says the outcome is not known. A key replays its answer for at least 15 minutes, and its words go to the agent at most once; a repeat sets `lookup: true`, which never sends them and answers `not-found` when the agent has no record. Presence gains `sessionSteer`. OpenCode serves it on published releases 2.1.2 to 2.6.5 of the binary the seat launched, and a send keeps the seat busy until OpenCode answers it. OwnerSession gains `sessionSteer` and the labels a page shows, and repeats a key only as a lookup, only for a send whose outcome is not known, on the process it first went to. A connector can close its command lane while it stays connected: queued and later owner commands and turns are refused `unavailable` with its reason, and presence stops offering them. OpenCode does so once the seat's own session is deleted or its status could not be verified, each with its own reason.
