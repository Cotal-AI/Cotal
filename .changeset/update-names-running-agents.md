---
"@cotal-ai/cli": patch
---

When agents run on a local stack's manager, `cotal update` now says so within seconds. It names them, leaves them and the manager as they are, and exits 1. Before, it waited ten minutes, then said only that the agent host stays on its old version, and exited 0. For Claude Code agents on Linux it also prints the commands that finish the update and keep their conversations. Agents that are asleep no longer hold the update up. `cotal update --self` still exits 0 when a manager stays on its version.
