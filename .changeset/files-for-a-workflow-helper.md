---
"@cotal-ai/manager": minor
---

A helper that a workflow starts gets the file permission of the run's starter when its persona names no `capabilities`: what the starter held when the run was admitted and still holds. Before, it got none. Write `capabilities: []` in the persona to start it without. Where another Manager of a signed-in mesh hosts the run, the helper starts without.
