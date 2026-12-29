---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/core": patch
"@cotal-ai/web": patch
"@cotal-ai/workspace": patch
---

Deleting an unknown channel on a space without an Auth service leaves the display label store unchanged. The dashboard's delete answer then reports `checked`. The console reports whether labels were cleared, and a partial purge explains why metadata could not be removed. Restore startup skips maintenance records that disappear and reports label storage errors without repeating the stream name.
