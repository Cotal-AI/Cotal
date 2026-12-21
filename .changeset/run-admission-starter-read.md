---
"@cotal-ai/core": minor
---

A run admission can now carry an optional `starter`, and the core reader accepts it; nothing writes it yet. When present it must be an object that is not a Proxy, with prototype `Object.prototype` or null, whose only own members are its enumerable `kind` and `id` data properties, with no hidden, symbol or accessor own member: kind `agent` with a permanent agent ID, or kind `person` with a person key. The reader reads only those two own properties and runs no caller code, so nothing inherited can stand in for them. Anything else makes the whole admission unreadable, and an admission without `starter` reads and serializes as before.
