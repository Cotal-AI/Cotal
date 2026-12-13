---
"@cotal-ai/connector-opencode": patch
---

The OpenCode model list is read with the environment a seat is launched with: the seat's OS allow-list, the provider keys OpenCode is given (`OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `NOUS_API_KEY`) and the names listed in `spawn.env`, so `cotal models` offers a model only when a seat would hold the key it needs. A name in the Manager's environment that is not on that list, such as another provider's key or an `OPENCODE_` setting, reaches neither the list nor a seat until it is named in `spawn.env`. A launch sets `OPENCODE_CONFIG_CONTENT`, `OPENCODE_SERVER_USERNAME` and `OPENCODE_DB` for each seat itself, so a `spawn.env` entry for one of them reaches neither the list nor the seat.
