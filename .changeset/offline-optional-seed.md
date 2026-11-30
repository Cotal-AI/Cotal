---
"@cotal-ai/cli": patch
---

When the built-in connectors already verify, an unfetchable optional extension no longer blocks ordinary commands or leaves a failed seed cursor after `cotal update`. Automatic retries use npm's settings, and commands that defer another attempt print a reminder. In a packed install, `cotal ext remove` can drop a missing optional extension offline with an empty cache when the retained built-ins have their required registry dependencies. If one of those dependencies is missing, removal leaves the installation unchanged and prints the command to retry online.
