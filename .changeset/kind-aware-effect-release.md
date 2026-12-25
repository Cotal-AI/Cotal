---
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

A program that drives workflow runs through the library can release a run before a chosen kind of effect. The optional `beforeEffect` hook gets the kind of the next live effect, such as `spawn`, before it is counted, recorded or started. The run can be resumed later without changing its pins.
