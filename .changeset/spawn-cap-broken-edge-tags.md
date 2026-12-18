---
"@cotal-ai/auth": patch
---

A spawn from an agent whose recorded parent link no longer verifies is refused when it asks for `tags`. That agent is already issued its scope without `tags`, and it could still hand `tags` to a new child. A spawn without `tags` enrolls as before.
