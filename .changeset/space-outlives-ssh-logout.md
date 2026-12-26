---
"@cotal-ai/cli": patch
---

On Linux, a space started in the background from an SSH or console login keeps running after you log out, also when lingering is off for the account. Since 0.180.0 systemd ended it about ten seconds after the last logout.
