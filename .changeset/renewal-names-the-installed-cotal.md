---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

A running agent keeps its connection after later updates. On Linux and macOS it renewed its sign-in with the version it was started under, and Cotal removes that version after a later update. The agent then kept running, but nobody could reach it. It now renews with the Cotal that is installed. An agent that already runs changes to this when it is started again, so an agent started before this version can still lose its connection.
