---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

A sign-in server that starts to refuse and then says nothing more counts as a server that doesn't answer: a sign-in that waits for your approval goes on, and a new one says that the address isn't answering. A token answer of `null` is refused with a sentence. Cotal Desktop opens approval pages at every loopback address, as the background service does, and an open "Add account" form no longer comes back by itself after the saved accounts couldn't be read for a moment.
