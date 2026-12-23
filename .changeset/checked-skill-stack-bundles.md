---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

Skill stacks now carry a checked version and content identity into every launch. Each shipped bundle has a manifest whose SHA-256 covers its canonical file listing, and a missing, malformed, incomplete, duplicate, irregular, or changed bundle refuses before an agent starts.
