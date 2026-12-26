---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal auth mint --replace` now also gives its warnings about the replaced credential when the new file is in place and confirmed but a later step failed. Before, that partial result did not say that the key of an old credential with no expiry was not revoked, or which key it is.
