---
"cotal-ai": patch
---

When `cotal daemon setup --space <s>` installs the Cotal background service and the sign-in after it is cancelled, declined, expires or is refused by `--no-input`, the command now says that the service is still installed and running, and names the command that removes it. Before, the last line said only that no sign-in was saved.
