---
"@cotal-ai/connector-jcode": minor
---

Jcode saved sessions. On Linux, the saved-session launch picker lists up to 16 of the operator's Jcode sessions recorded for the exact launch directory, read from their Jcode home with the journal applied. It lists the sessions Jcode's own picker shows by default and leaves out one still running in a live process. Each row is titled "Jcode session" with its date. A selection is read again, refused if it changed since it was listed, and forked into the new agent's home through the same approved path as a live fork, so the agent's record names an opaque reference. `cotal spawn --resume <id>` is unchanged.
