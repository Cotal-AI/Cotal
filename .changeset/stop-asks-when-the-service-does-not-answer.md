---
"cotal-ai": patch
---

`cotal daemon stop` now asks when the background service runs but doesn't answer in your terminal, for example because `XDG_RUNTIME_DIR` is another folder there. Before, it saw no agents and stopped the service and its agents without a question. A service that is already stopped is still stopped without one.
