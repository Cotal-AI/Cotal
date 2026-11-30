---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

A space moved onto the current Cotal Cloud address connects again. When a computer used Cotal Cloud through both `cloud.cotal.ai` and `cotal.cloud`, each space was moved onto `cotal.cloud`. The route its Manager had kept for asking Cloud for authority still named the old address, so every renewal was refused and the window stayed on "This computer is starting" with "Can't connect this space." That kept route now moves with the space, under the same four conditions as the space itself. Both addresses must be on the fixed Cloud list, with the same issuer, the same person and the same space. A computer already in that state recovers by itself the next time the background service checks the account, with nothing to press. Any other change to that route is still refused.
