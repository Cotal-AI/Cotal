---
"cotal-ai": patch
"@cotal-ai/seat": patch
---

A stopped background service reports how many agents a custodian holds for it, and Remove asks before it removes a service that holds any.

The count comes from a bounded, read-only look at the custody store, and it reads unknown, never a lower number, when anything cannot be read or the count passes 120.
