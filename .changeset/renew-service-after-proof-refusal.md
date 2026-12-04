---
"@cotal-ai/auth": patch
---

Service endpoints can recover when the authority rejects an expired renewal proof. The renewal source replays its saved activation once using the signed-in login, with the same approval and root checks.
