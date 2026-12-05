---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Cotal reconciles a missing connector selection before starting a hosted Manager on Linux or macOS. The installed CLI checks its connector selection even when the shared seed stamp names the installed release. When npm cannot reach the registry during connector reconciliation, Cotal reports the registry problem and tells you how to retry the update.
