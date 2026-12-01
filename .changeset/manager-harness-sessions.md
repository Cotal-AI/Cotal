---
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
---

A person can list the saved sessions a harness keeps for a folder on their own Manager and fork one into a new agent. The Manager's new `harness-sessions` command (revision 59) names each session by a short-lived handle that `spawn`'s `resume` accepts, and lists the seat modes a connector offers in `launchOptions["seat-mode"]`, which `spawn` now checks before launch.
