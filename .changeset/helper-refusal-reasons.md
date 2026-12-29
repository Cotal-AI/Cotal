---
"@cotal-ai/auth": patch
---

Refused starts of a helper now say what is wrong. When the agent that asked lost a right while the start was under way, the answer is "permission denied" and names the right, and no longer says that the outcome is unknown. When a connected chat asks for a name that is taken, the answer says who has the name and asks for another one. A name held by an agent of another Manager is refused with the advice to stop that agent where it was started, or to choose another name.
