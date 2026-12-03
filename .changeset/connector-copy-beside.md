---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

Connector seeds, repairs, adds and removals no longer change the connectors that running agents use. They work on a copy that new launches switch to when the change is complete, and Cotal removes an earlier copy once no running process uses it.
