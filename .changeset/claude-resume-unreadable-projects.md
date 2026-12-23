---
"@cotal-ai/connector-claude-code": patch
---

Resuming a Claude Code chat with `cotal spawn --detach --resume` no longer fails because your account can't read another Claude project folder or another chat's transcript. If the chat you ask for can't be read itself, the command still refuses.
