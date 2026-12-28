---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/pi": patch
---

The condition of a failed turn no longer holds the model provider's own text. It has a fixed sentence, which names the cause when the agent's application reports one, such as "The model provider refused the sign-in (401).". ACP clients show the sentence, and the roster shows the short code, such as `auth`. For a Codex error that is not tried again, an HTTP status from 400 to 599 now decides the code.
