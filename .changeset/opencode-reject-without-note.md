---
"@cotal-ai/connector-opencode": patch
---

An OpenCode agent now answers in the same turn when you reject its permission request without a note. OpenCode ends the turn on a rejection that carries no message, so the connector sends `The user declined this tool call` in its place, and the model reads it as the call's result, as it reads a note.
