---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

Every `cotal update` now records how long each of its steps took, so a slow update can be traced to the step that was slow. The numbers are saved under `lastAttemptTiming` in `update-attempt.json` after the update has written its own result, for manual and automatic updates, whether they succeed or fail.
