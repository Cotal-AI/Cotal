---
"@cotal-ai/connector-core": patch
---

`cotal_orientation` tells an agent which start capabilities its launch left out. An agent without `spawn` or `run` has no `cotal_spawn` or `cotal_run`, and nothing said why or how to get them. The card now names the missing capability and says that whoever runs the agent can add it to the persona and start the agent again.
