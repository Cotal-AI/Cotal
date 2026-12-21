---
"@cotal-ai/core": minor
---

A run admission can now carry an optional `starter`, and the core reader accepts it; nothing writes it yet. When present it must be a plain record, never a Proxy, with prototype `Object.prototype` or null, whose only members are its own enumerable `kind` and `id` data properties, with no inherited, hidden, symbol or accessor member: kind `agent` with a permanent agent ID, or kind `person` with a person key. Anything else makes the whole admission unreadable, and an admission without `starter` reads and serializes as before.
