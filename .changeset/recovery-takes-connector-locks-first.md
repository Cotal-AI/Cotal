---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

An interrupted update's recovery takes the connector seed lock and the extension writer before it rewrites the update record, so the record is left alone while a process of the failed update is writing connectors. A command that arrives while the recovery is running completes after the recovery.
