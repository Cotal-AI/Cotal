---
"@cotal-ai/cli": patch
---

On Linux, a background service that Cotal starts from an SSH or console login, such as the broker or the Manager after `cotal up --detach`, now keeps running after you log out when lingering is off for the account and systemd leaves a login's processes alone, as it does by default on Debian and Ubuntu. Since 0.180.0 such a service could end about ten seconds after the last logout. On a computer that ends a login's processes (`KillUserProcesses` or `KillOnlyUsers`) you still need lingering. A service that already runs keeps its place until it is started again.
