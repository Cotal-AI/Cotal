---
"@cotal-ai/cli": patch
---

A chat, a send, a join or an invoke no longer waits while another Cotal command is changing the installation. `cotal chat`, `send`, `join` and `invoke` skip the automatic connector reconcile before they start, because none of them installs, launches or loads a connector. Commands that do, such as `spawn`, `setup` and `up`, still reconcile first, and `cotal update` still reconciles every connector and extension or fails.
