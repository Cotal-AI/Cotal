---
"@cotal-ai/connector-opencode": patch
---

An agent on OpenCode 2.6.7 no longer ends when your list of OpenCode plugins changes, or when the Cotal plugin's files change while it runs. OpenCode sets its plugins up again then, and the agent goes on in the same session. Until now that worked on OpenCode 2.4.3 and 2.5.1 only; on 2.6.7 the agent left the mesh and ended with exit code 1.
