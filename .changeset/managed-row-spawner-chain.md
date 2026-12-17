---
"@cotal-ai/auth": patch
---

A managed agent's ledger row now records which agents launched it. The authority writes the chain once at admission, nearest spawner first, and a later write never changes it. A launch by a person records an empty chain, and a child of a spawner with no recorded chain records none. A census function refuses enablement while a live managed row has no recorded chain.
