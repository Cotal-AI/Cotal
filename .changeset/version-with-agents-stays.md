---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

Cotal keeps an older version while an agent or a Manager that was started under it still runs. On Linux and macOS the background service removes older versions a minute after it starts. An agent started under one of them could then no longer renew its sign-in, and nobody could reach it. Such a version now stays until its last agent has ended and the service starts again. The service's log names the version that it keeps and why.

This also helps agents that already run when you update to this version. A chat in the Cotal app that was opened before the sign-in repair is not covered: open it again.
