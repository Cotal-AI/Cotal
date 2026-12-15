---
"@cotal-ai/connector-opencode": patch
---

An OpenCode 2.x agent launched with a model stores that model, with its variant, on the session it creates and on a session it continues, reopens or forks that stores none. OpenCode ends a turn on a model it does not list with Model unavailable, and the agent shows a model condition. The agent's naming request carries the same model and is not sent to a session that does not store it. A launch whose model OpenCode does not store on the session ends with an error naming the model.
