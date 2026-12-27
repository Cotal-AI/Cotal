---
"@cotal-ai/core": minor
"@cotal-ai/auth": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
---

A new capability token, `artifacts-read`, lets an agent open the files attached in the channels it reads and do nothing else with files. It gets the `cotal_artifact_fetch` tool and no tool that sends. `artifacts` is unchanged and still covers both. Grant it in a persona's `capabilities`, at spawn, or with `cotal auth grant --scope`. An earlier release refuses the name in a Manager's launch and in `cotal auth grant --scope`. A connection request cannot ask for it yet; a connection honors it when its grant carries it.
