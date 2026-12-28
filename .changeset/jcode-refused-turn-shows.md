---
"@cotal-ai/connector-jcode": patch
---

A Jcode turn that fails before any output now shows in the Session as a failed run. When the model provider refused the sign-in, for example, the Session showed nothing for that turn, and only the agent's presence said that it had failed. The run carries the fixed words "run failed" and nothing of the provider's answer. Text that Jcode streams while it has no session journal, as after a failed turn, now shows at once and no longer waits for the saved reply.
