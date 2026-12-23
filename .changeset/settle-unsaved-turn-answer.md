---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A workflow turn whose answer was never saved now ends. When an agent answered in time but the manager restarted, or its save was refused, before the answer was recorded, the turn stayed pending for good: the manager read it again every 5 seconds, and every later manager with the same ID picked it up. The agent can still retry for five minutes past the deadline. After that the manager records the turn as `uncertain`, with the reason, and stops reading it. A run sees the catchable `L4003`.
