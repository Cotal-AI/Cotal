---
"@cotal-ai/connector-hermes": patch
---

On Linux and macOS, a stop that arrives while a Hermes agent's gateway is being started now ends the gateway too. Before, the launcher could end at once in that moment and leave the gateway running.
