---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

On Windows, a Codex agent that can't run is refused before anything is created, with the reason. Such an agent needs a link to your Codex sign-in, and Windows lets an ordinary account make one only when Developer Mode is on. Before, the agent was created and then ended with `EPERM: operation not permitted, symlink`. Cotal changes no Windows setting. The Codex plugin for your own conversations works without Developer Mode.
