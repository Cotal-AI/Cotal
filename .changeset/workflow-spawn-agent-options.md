---
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

A workflow `spawn` can now name the agent type that runs the helper, and a run started with `cotal run start --local` can pass launch options to it. Both go to the manager as `cotal_spawn` sends them and are part of the step's identity when present, so a recorded spawn that names neither keeps its hash. `launchOptions` run only when the operator's own `cotal run` drives the step; any other drive, a Manager's included, refuses them with L4000 before anything is submitted, because no connector has an allowlist of option keys yet. Do not put a secret in either option.
