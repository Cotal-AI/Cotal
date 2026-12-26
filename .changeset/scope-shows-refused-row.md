---
"cotal-ai": patch
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

When one branch of a `parallel` or a `fanOut` is released or held and a finished step in another branch can then not be recorded, the workflow run now ends with that journal error. Before, it ended as released or held, and the lost row was mentioned nowhere. A run that would be recorded as `released` while it is being moved to another Manager stays `running`, so the next Manager takes it back.
