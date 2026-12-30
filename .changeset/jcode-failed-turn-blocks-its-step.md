---
"@cotal-ai/connector-jcode": patch
---

A workflow step whose Jcode agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason. It reported nothing until the step's deadline. The same holds for the one task of a `once` helper, and for a turn that ends because the connection to Jcode is lost. A turn that the agent's own terminal started still ends as done when it fails.
