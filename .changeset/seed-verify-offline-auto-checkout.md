---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

In a source checkout, the offline repair of `cotal update --self` and the same-generation automatic connector reconcile read a built-in connector as current when its installed files match the files npm selects for packing from the connector's source folder, and do not reinstall it. The check of a published install does not change.
