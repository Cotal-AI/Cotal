---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

Add a target-pinned ephemeral JetStream pause profile, local turn-boundary hold coordinator, and local CLI update cutover caller for pausing an occupied legacy Manager's per-seat durables at idle turn boundaries within a 600 s pre-prepare cap, preserving and resuming seats on the replacement Manager, and lifting holds cleanly without moving when the cap is reached.
