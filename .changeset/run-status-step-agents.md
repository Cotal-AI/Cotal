---
"@cotal-ai/manager": minor
"@cotal-ai/runtime": minor
"@cotal-ai/core": minor
---

A `run-status` step row names the agents the step produced or addressed, as `agents`. A settled `spawn` or `participant` names the agent it made, a `turn`, `ask` or `monitor` the agent it addressed, and a `notify` every agent it told. An `ask` and a `notify` now record that agent with the step. This changes the Manager browser contract to revision 65 without changing who can read a run.
