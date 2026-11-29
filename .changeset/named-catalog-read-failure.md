---
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

When a named connector cannot load its package or read its model catalog, `cotal models` reports the cause and exits 5. Looking up an application that is not installed still exits 2.
