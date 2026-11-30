---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
---

Route shared connector diagnostics to the private Codex host log after terminal handoff so they do not interrupt the TUI. Startup and headless diagnostics still go to stderr.
