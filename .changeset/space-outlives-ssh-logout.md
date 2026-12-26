---
"@cotal-ai/cli": patch
---

On Linux, a background service that Cotal starts from an SSH or console login, such as the broker or the Manager after `cotal up --detach`, keeps running after you log out, also when lingering is off for the account. Since 0.180.0 systemd ended it about ten seconds after the last logout. A computer that ends a login's processes (`KillUserProcesses`) still needs lingering. A service that already runs keeps its place until it is started again.
