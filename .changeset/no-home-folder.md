---
"cotal-ai": patch
---

For an account without a home folder, such as a user id that a container was started with, every `cotal` command now says so and names the variable to set. Before, each one ended with a program error. `cotal --version` still answers where both `COTAL_HOME` and `XDG_CONFIG_HOME` name a folder.
