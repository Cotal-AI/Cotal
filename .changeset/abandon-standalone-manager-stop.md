---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

`cotal service stop <name> --instance <id> --abandon-stop <request-id> --yes` gives up a stop that a manager started on its own never confirmed, for example because it was killed while stopping. Before, `start`, `stop`, `restart` and `remove` all refused that manager with no command to recover it. Each refusal now names the request ID and this command. It refuses while the manager or the command that sent the stop still runs, and warns that the stop's outcome is not confirmed.
