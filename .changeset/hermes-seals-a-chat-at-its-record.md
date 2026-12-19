---
"@cotal-ai/connector-hermes": patch
---

Hermes: stop a reply streaming a second time after it was saved

A draft holds no id until the stream consumer runs it, so the count of ids taken at the moment a
response was saved could not cover a draft still queued: it arrived above that count, the guard
passed it, and the text of record streamed a second time under a key the record does not name.

The chat is now sealed when its record is written and unsealed when its next model request starts,
so the drop is a fact about the chat rather than about an id. Hermes calls that hook once per API
request, inside its retry loop, so a turn that breaks for a tool call starts each later stretch
through it and the next stretch still streams. Closing the stream and sealing the chat are one
critical section, so a draft cannot arrive between them.
