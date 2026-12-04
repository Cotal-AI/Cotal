---
"cotal-ai": minor
"@cotal-ai/workspace": minor
---

Windows background service updates can keep hosted Managers and their agents running. Managers started by the new service run in separate scheduled tasks and keep their mesh leases across service replacement or recovery. A first update from an older Windows service still waits for its agents to finish.
