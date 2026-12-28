---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

Codex agents on Windows can run commands in project folders by default. Cotal selects the unelevated filesystem sandbox when no sandbox backend was chosen. Codex then adds one access entry to the project folder, and the entry stays after the agent has ended. The Codex page says how to remove it.
