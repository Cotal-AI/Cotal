---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

A credential's recorded source is accepted only in the three forms the protocol allows: the root on its own, a chain of handles with none twice, or one session. A mixed or repeated chain, such as the root together with a session, is now refused when the credential is recorded and when the record is read. No released version writes such a chain.
