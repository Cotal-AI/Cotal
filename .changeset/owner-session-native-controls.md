---
"@cotal-ai/owner-session": minor
"@cotal-ai/workspace": minor
---

An owner session can read an agent's native controls (MCP servers, extensions, saved sessions and the rest) page by page with `readNativeControls`, carry out an offered action with `runNativeAction`, and read how far it got with `readNativeActionState`. Every call is pinned to the agent's current process, an action is never sent twice, a lost reply reads `unknown` until the agent settles it, and a sign-in link is never kept in the session's state. `@cotal-ai/workspace/owner-session` makes the same calls over NATS for one pinned process, and lists a harness's saved sessions before launch from one named Manager with `listHarnessSessions`.
