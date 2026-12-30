---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

On macOS, a Claude Code agent can sleep and wake again in the same conversation, and it goes on in its conversation after its process ended. An agent that already sleeps there can be woken as well. If another account could write to the saved conversation, the agent stays as it is and the answer says why.
