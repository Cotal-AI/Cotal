---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/core": patch
---

A first start of an OpenCode 1 agent can avoid a minute spent waiting for a dependency lock, and it can keep running while OpenCode sets itself up. When you choose only a model for OpenCode 1, Cotal checks it in the starting session before the agent joins, and refuses a model of a provider that OpenCode isn't signed in to.
