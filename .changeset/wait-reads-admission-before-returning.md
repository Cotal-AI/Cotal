---
"@cotal-ai/runtime": patch
---

A hosted run's channel wait now reads the run's admission again before it returns the messages a fetch brought back, as SPEC 14.8 requires. Before, the admission was read only before the fetch, so a message that arrived during the fetch's two-second poll reached a run revoked during that poll.
