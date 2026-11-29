---
"@cotal-ai/acp": patch
---

An ACP client thread now draws a tool call from the view the agent publishes with its arguments: its kind, title, files and diffs, also for a tool the thread has no table for. A call with no view, from an agent on an older Cotal or replayed from before views, and the to-do and task tools are drawn as before.
