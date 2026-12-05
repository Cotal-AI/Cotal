---
"@cotal-ai/connector-jcode": minor
---

On Linux, a running managed Jcode seat can be forked into a new agent through the Manager's live fork source. The seat exports its current session from its own home with its journal applied, 2 MiB at most, and refuses while it runs a turn or while an operator TUI is attached. The new agent checks the export against the approved revision, session and folder, writes its fork the same way as an explicit resume, and records an opaque reference instead of the source session id.
