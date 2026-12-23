---
"@cotal-ai/auth": patch
---

A space's sign-in service recovers by itself when the broker doesn't answer the first time it lists its credentials or obligations. Before, that one timeout was remembered, and every later listing failed with it until the service restarted, so removing an agent or taking over its identity kept failing.
