---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
---

An agent's owner can steer the turn it is running: `steer` hands the owner's words to that turn for the run they are looking at, with a key that never hands the same words over twice. One steer is with the harness at a time, until the harness answers it; another meanwhile is refused at once. Steer keys belong to the agent's runtime and survive a re-serve, and nothing is handed over once the agent starts to stop. No connector serves `steer` yet; presence shows a `steer` flag when one does. `CotalEndpoint.runtimeId` gives the runtime id the endpoint's presence carries.
