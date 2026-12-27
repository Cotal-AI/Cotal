---
"@cotal-ai/runtime": patch
---

A step of a hosted workflow run outlasts a broker that goes away under it. A `turn`, an `ask`, a `spawn`, a `wait` or a `sleep` whose request or read was under way when the broker stopped failed the whole run with "server shutdown", "timeout" or L4026. The request now waits until the broker answers and is made again, and the step goes on where it was. A turn or a spawn without an answer is submitted again under the same goal id with the same content, so the agent gets it once. A deadline that passes in that time still ends its step.
