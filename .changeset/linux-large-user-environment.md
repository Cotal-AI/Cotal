---
"cotal-ai": patch
---

Hosted Managers start on Linux when the systemd user environment is larger than 16 KiB. The check that systemd is running now reads the whole environment instead of refusing at 16 KiB.
