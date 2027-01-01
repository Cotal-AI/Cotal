---
"@cotal-ai/connector-core": patch
---

Keep an agent working when a step fails right after it joined the mesh. Since 0.254.0 the next try followed without a pause, so the agent hung at full load and wrote the same log lines without end. It now waits between two tries. An unusable Manager ID costs the agent its workflow turns, with one log line, and nothing else.
