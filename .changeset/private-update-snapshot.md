---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On Windows, finishing an interrupted update now checks that no other account can write the saved copy it puts back. If one can, the update names the folder and restores nothing.
