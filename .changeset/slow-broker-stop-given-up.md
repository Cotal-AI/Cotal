---
"@cotal-ai/cli": patch
---

A broker saved as a service of its own can be used again after a stop that was never confirmed, for example because the broker needed longer than 30 seconds to exit. `cotal service stop <name> --abandon-stop <request-id> --yes` now gives up a broker's stop too, once its process has exited, and the refusals of `stop`, `start` and `remove` name that command.
