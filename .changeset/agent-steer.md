---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
---

An agent's owner can steer the turn it is running: `steer` hands the owner's words to that turn for the run they are looking at, with a key that never hands the same words over twice. A second steer while one is still with the harness is refused at once. No connector serves `steer` yet; presence shows a `steer` flag when one does.
