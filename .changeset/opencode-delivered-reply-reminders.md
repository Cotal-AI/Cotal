---
"@cotal-ai/connector-opencode": patch
---

OpenCode 2.x only reminds agents to reply to messages carried by a delivered prompt. A prompt that fails or is cancelled before delivery cannot trigger a reminder on an unrelated turn.
