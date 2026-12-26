---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

`cotal down --preserve-state` no longer refuses with "unmanaged endpoints are live" because of an agent the manager holds asleep.
