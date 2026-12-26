---
"@cotal-ai/lang": patch
"cotal-ai": patch
---

A `race` that can't record a finished step now ends the run with that step also when another branch was held first or couldn't record a step that did nothing. Before, the run named the other branch, and the lost row was mentioned nowhere.
