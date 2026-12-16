---
"@cotal-ai/connector-codex": patch
---

A managed Codex agent with no saved Codex login now refuses to start, even when `OPENAI_API_KEY` is set, instead of starting and failing every turn with a 401. Codex's app-server does not read that variable, so the connector's launch check no longer accepts it. Its message now says to run `codex login`, or to save an API key with `printenv OPENAI_API_KEY | codex login --with-api-key`.
