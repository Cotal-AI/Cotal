---
"@cotal-ai/cli": patch
---

Use the same broker connection check throughout a component status report on open and static-auth meshes. A listener that stops accepting connections after a handshake timeout no longer gets two different diagnoses in one report.
