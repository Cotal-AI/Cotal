---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

When `cotal auth mint --replace` replaces an agent credential with another one of the same space's account, its receipt now also names each deny row the old credential has and the new one does not have. The replacement is made as before.
