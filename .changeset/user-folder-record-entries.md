---
"@cotal-ai/workspace": patch
---

Cotal reserves `telemetry.json` and `conversation-device`, the records it keeps in the OS user's Cotal folder, as its own records. Under a redirected Cotal home it now refuses project starts at or below `<Cotal home>/telemetry.json` and `<Cotal home>/conversation-device`. It does the same for `codex-alternate.json`, a record Cotal already kept in its home but had left off its list.
