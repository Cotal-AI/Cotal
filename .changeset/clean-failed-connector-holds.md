---
"@cotal-ai/workspace": patch
---

A full disk no longer makes Cotal keep every older copy of its connectors. When recording which copy a process or agent uses failed part way, the incomplete record stayed behind, and from then on every setup and update left another full copy on the disk. Cotal now removes the incomplete record before it reports the error.
