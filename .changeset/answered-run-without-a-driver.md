---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
"@cotal-ai/connector-core": patch
---

A workflow run no longer asks the same question again when the Manager that drove it is gone. The answer was accepted and saved, but `cotal run show` and `cotal_run status` kept listing the question as open and said nothing else. They now list the answer as not recorded yet and name the way on: start that Manager again, or continue the run with `cotal run resume`, which goes on with the saved answer.
