---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

A manager started on its own no longer stays stuck in `stopping` when the terminal or service that ran it, such as launchd, is killed after the manager confirmed its stop. `cotal manager start`, `cotal manager stop` and `cotal service remove` now read the manager's own stop receipt, record the stop and continue, including for a manager an earlier release left stuck. A stop the manager never confirmed is still refused.
