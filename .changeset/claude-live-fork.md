---
"@cotal-ai/connector-claude-code": minor
---

Claude Code live forks. On Linux, a running managed Claude Code seat can be forked into a new agent through the Manager's live fork source. The seat's command mod now reports whether a main turn is running, how many have started and the session id. The seat reads its transcript, 2 MiB at most, only between two such answers that agree it is idle, and reads it twice. The new agent checks the snapshot against the approved revision, session and folder, and forks it the same way as a saved session. The source session is left unchanged and keeps running.
