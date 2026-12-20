---
"@cotal-ai/core": minor
---

A run admission can now carry an optional `starter`, and the core reader accepts it. When present it must be a plain record with exactly `kind` and `id`: kind `agent` with a permanent agent ID, or kind `person` with a person key. Anything else makes the whole admission unreadable, and an admission without `starter` reads and serializes as before. Nothing in this release writes the field.
