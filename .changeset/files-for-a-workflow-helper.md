---
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
"@cotal-ai/runtime": minor
---

A helper that a workflow starts gets the file permission of the run's starter when its persona names no `capabilities`: what the starter held when the run was admitted and, on a mesh with sign-in, still holds. Before, it got none. Write `capabilities: []` in the persona to start it without. If the starter loses the permission during the run, the next helper starts with what is left, and the run goes on. Only the helpers of an agent with `admin` on a hosted space keep what it held when the run began. Where a person's grant cannot be read, the helper starts without a file permission.
