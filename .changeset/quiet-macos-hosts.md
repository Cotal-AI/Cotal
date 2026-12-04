---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On macOS, the background service can update while hosted agents keep running. Managers started by the updated service run in separate LaunchAgents, so they keep their agents and mesh connections when the daemon changes version or recovers from a crash. An update from an occupied legacy service waits for its agents to finish before activating.
