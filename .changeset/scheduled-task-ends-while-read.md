---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, reading one of Cotal's scheduled tasks doesn't fail any more when a run of it ends during the read. Stopping or restarting a space or the background service could fail on that.
