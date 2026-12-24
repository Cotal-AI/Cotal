---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

On Windows, restoring the connectors saved before an interrupted update now checks who can write every file in the saved copy, not only its folders. If another account can change one, nothing is moved, and the message names the file.
