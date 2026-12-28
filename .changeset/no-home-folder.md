---
"cotal-ai": patch
---

For an account without a home folder, such as a user id that a container was started with, every `cotal` command now says so and names the variable to set. Before, each one ended with a program error. `cotal --version` still answers where the environment names Cotal's own folders.
