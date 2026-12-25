---
"cotal-ai": patch
---

When `cotal daemon setup --space <s>` installs the Cotal background service and the sign-in after it does not finish, for example because it is cancelled, declined, expired or refused by `--no-input`, the command now says that the service is still installed and running, and names the command that removes it. Before, that refusal did not mention the service.
