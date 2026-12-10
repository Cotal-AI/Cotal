---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

A Claude Code seat no longer restarts its event emitter at the start of a session, and a watcher no longer sees a turn with no end. Two callers in one process that asked for the same principal's event lock at the same moment were refused by the process's own lock file, as if another emitter held it.

An acquire of the event lock now joins the acquire of the same path that is still running, and the Claude journal's open does the same, so the lock and the journal path are asked for once. A lock held by another process is still refused and a lock left by a process that is gone is still reclaimed. A turn end that an earlier run already dropped is not sent again.
