---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

Codex agents on Windows can run commands in project folders by default. Cotal selects the unelevated filesystem sandbox when no sandbox backend was chosen. Codex then adds access entries to the project folder, to `.git`, `.codex` and `.agents` in it and to the agent's private temporary folder. They stay after the agent has ended. The Codex page says how to remove them.
