---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

In a source checkout, `cotal update` reads a built-in connector as current when its installed files match the files npm selects for packing from the connector's source folder, and reinstalls it otherwise. If npm cannot be run there, it reinstalls. The check of a published install does not change.
