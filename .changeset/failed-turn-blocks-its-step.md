---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
---

A workflow step whose agent's turn failed, such as one the model provider refused, now ends as `blocked` with the reason for Codex, OpenCode and Jcode agents too. A Codex or OpenCode agent reported such a step as `done`, so the workflow went on as if the work had happened, and a Jcode agent reported nothing until the step's deadline. The same holds for the one task of a `once` helper.
