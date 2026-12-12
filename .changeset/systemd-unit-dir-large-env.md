---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Linux, installing, starting, stopping, repairing and checking the background service, and updating Cotal, work when the systemd user environment is larger than 64 KiB. Before, these commands said the systemd user manager did not answer, although it had. The user manager's environment is now read up to 8 MiB, the same bound hosted Managers use.
