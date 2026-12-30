---
"@cotal-ai/auth": patch
---

The Auth service now removes the small files it writes at a sign-in, about an hour later. They used to stay in its state folder for good, two or three for each sign-in. The files of grants, started agents and workflows stay as they are.
