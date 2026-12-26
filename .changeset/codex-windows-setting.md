---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-codex": patch
---

On Windows, the app now says before you start an agent that Windows doesn't let your account run Codex agents. The Codex row in **Agent apps** gives the reason and offers **Open Windows Settings**, which opens the page with Developer Mode and changes nothing. Your organization may block this setting. When Cotal can't tell whether Windows allows it, the row says so instead of calling Codex ready.
