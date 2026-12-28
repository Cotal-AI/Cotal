---
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
"@cotal-ai/runtime": minor
---

A helper that a workflow starts normally gets the file permission of the run's starter when its persona names no `capabilities`. Before, it got none. Write `capabilities: []` in the persona to start it without. If the starter loses the permission during the run, the next helper normally starts with what is left, and the run goes on.
