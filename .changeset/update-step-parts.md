---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

The update timing record now splits the archive check and the connector reconciliation into their parts, so a slow Windows update can be traced inside those two steps. `partsMs` adds the two archive reads, the connector seed set, its verification children, the connector refresh and the operator extension update, and `snapshotEntries` counts what the recovery snapshot copied. Recording the parts changes nothing about how an update runs.
