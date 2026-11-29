---
"@cotal-ai/cli": patch
---

A foreground broker's crash repair names its original project even if startup did not specify `--root`. Following the repair from another project no longer starts a broker with that project's empty store.
