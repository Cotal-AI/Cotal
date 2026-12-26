---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/manager": patch
---

On Windows, a Codex agent gets your saved Codex sign-in through a link, and for most accounts Windows allows one only when Developer Mode is on. When Windows confirms that it won't allow the link, Cotal now refuses the agent and says why. A start through the Manager is refused before the agent is created. Before, the agent was created and then ended with `EPERM: operation not permitted, symlink`. Cotal changes no Windows setting. The Codex plugin for your own conversations needs no such link.

A Manager whose agents start on another computer no longer asks its own computer whether Windows allows the sign-in link there. The other computer checks that itself.
