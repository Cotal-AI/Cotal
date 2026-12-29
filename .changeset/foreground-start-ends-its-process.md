---
"@cotal-ai/cli": patch
---

Stop a service's process when `cotal service start <name> --foreground` or `cotal manager start --foreground` gets a SIGINT or SIGTERM while that process is still coming up. The command ended alone before, and the process kept running with its port and its connection, owned by nobody. A manager that is not ready yet keeps its agents.
