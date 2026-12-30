---
"@cotal-ai/manager": patch
---

When you closed the old tab of a team's agent and booted the team again at once, the agent could be missing: the old one was still on the mesh for some seconds, so the Manager refused the new one, and only its log said so. The Manager now waits up to about two minutes for the old agent to leave, and then starts the new one.
