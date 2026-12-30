---
"cotal-ai": patch
"@cotal-ai/core": patch
---

Managers start faster in a busy space. A Manager could use its local copy of the credential history only when no other agent of the space wrote anything during the check, so in a space with many agents it read the whole history at every start.
