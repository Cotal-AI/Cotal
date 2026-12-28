---
"@cotal-ai/workspace": patch
---

The coding skill "Verify a release" (`coding-skills` 1.0.3) now tells an agent to look for holds a second time, right before the step that makes a version live. Before, it could miss one that was set after its first check.
