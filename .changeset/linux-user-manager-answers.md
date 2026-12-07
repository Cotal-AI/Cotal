---
"cotal-ai": patch
---

Hosted Managers start on Linux when the systemd user environment is larger than 16 KiB. The check that the user service manager answers no longer reads its environment. When the manager does not answer in time, Cotal Desktop says so and offers Check again, instead of saying systemd is missing.
