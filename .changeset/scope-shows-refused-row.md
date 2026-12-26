---
"cotal-ai": patch
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

A workflow run that can't record a finished step now says so, also when another branch of the same `parallel` or `fanOut` was released or held first. Before, the run ended as released or held, and the lost row was mentioned nowhere.
