---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

When agents run on a local stack's manager, `cotal update` now says so within seconds. It names them, leaves them and the manager as they are, and exits 1. Before, it waited ten minutes, then said only that the agent host stays on its old version, and exited 0. Where Claude Code agents on Linux can sleep, it also prints the commands that finish the update and keep their conversations. The line about the manager at the start of the update no longer gives a restart command when a later line covers that manager, or when a manager of a local stack has the new version already. Agents that are asleep no longer hold the update up. `cotal update --self` still exits 0 when a manager stays on its version.
