---
"@cotal-ai/connector-claude-code": patch
---

Create Claude picker forks before the first turn and keep an opaque reference to the new copy. Manager recovery reopens the existing fork and refuses a missing or replaced copy instead of forking the original again. Explicit ID and carried resumes are unchanged.
