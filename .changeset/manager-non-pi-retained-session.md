---
"@cotal-ai/manager": patch
---

Retained agents keep their session pointers when a batch resume fails preflight. The manager validates launch options without consuming the pointers and builds each executable launch only when that seat is ready to start. For older inventories, it uses the connector's recorded session pointer and looks in `.cotal/pi-sessions` only for Pi seats. A Codex or OpenCode seat with neither a session ID nor a recorded pointer refuses resume and names the connector.
