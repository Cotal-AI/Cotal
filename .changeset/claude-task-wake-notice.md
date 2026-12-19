---
"@cotal-ai/connector-claude-code": patch
---

A Claude agent woken for a relayed task is no longer told "0 Cotal messages waiting". The wake notice now counts waiting run turns as tasks, for example "1 Cotal task waiting", and a wake with no task and no message waiting sends no notice.
