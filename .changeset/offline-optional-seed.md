---
"@cotal-ai/cli": patch
---

An unfetchable optional extension does not block commands that do not need it. After a manual npm upgrade, Cotal names a stale extension, refuses to load it, and retries on the next command that reconciles extensions. When the built-ins already verify, a failed `cotal update` leaves them and the seed cursor untouched. In a packed install, `cotal ext remove` can drop a missing optional extension offline with an empty cache when the retained built-ins have their required registry dependencies. If one of those dependencies is missing, removal leaves the installation unchanged and prints the command to retry online.
