---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

Cotal checks its Windows home before saving the space list and selection, skills and their settings, trusted projects, prepared spaces, remembered chats, and other protected records. If the check refuses a write, `cotal status`, `cotal doctor` and the app show what to fix.

A Cotal folder that is a link or a junction is refused as well. Put the real folder in its place.

The PowerShell repair replaces the folder's access list in one write. Files already inside keep their own access entries.
