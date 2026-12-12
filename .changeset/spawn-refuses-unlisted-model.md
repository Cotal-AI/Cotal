---
"@cotal-ai/core": minor
"@cotal-ai/connector-claude-code": minor
---

A spawn now refuses a model its application's catalog does not list, before anything launches. Before, only a chosen variant or mode was checked, so a spawn that named a model the application could not run started a seat whose first turn failed. A catalog row may now list aliases: Claude lists the model each alias resolves to, so a spawn takes `claude-opus-5-5` as well as `opus`. A connector may also say which model its application runs for a value the list does not show: Claude asks `claude`, so a spawn takes `best`, `opusplan` and the `[1m]` forms as the listed model each runs. A catalog may also say it is incomplete: Claude does so unless it is signed in with a claude.ai subscription, since an API key or another endpoint can serve models its list does not show. The model is left to the application when it lists no catalog, its catalog is incomplete or reports none, or the catalog or that answer cannot be read.
