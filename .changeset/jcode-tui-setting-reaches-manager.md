---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`COTAL_JCODE_TUI=0 cotal up --detach` now reaches the background Manager, as `COTAL_CODEX_TUI` does. Without it, a Jcode agent of that Manager opened Jcode's terminal view and couldn't be put to sleep.
