---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
---

A Claude Code agent without a terminal, the default on Windows, now shows in the roster why a turn failed, such as a used-up quota or a refused sign-in. While Claude Code tries a refused call again, the roster says that too. Until now such an agent looked idle after a failed turn. A Codex turn the provider refuses with HTTP 402 now also reads as a used-up quota or a due payment.
