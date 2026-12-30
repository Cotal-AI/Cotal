---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

Signed-in agents recover their endpoint listing when they retry a failed first connection. The retry uses a fresh connection name so the auth service can issue permissions for that connection.
