---
"@cotal-ai/acp": patch
---

Refuse invalid UTF-8 in T3 Code and Zed settings before setup or update can rewrite unrelated values. Recheck the encoding before replacing the file so a change made after the first read is preserved.
