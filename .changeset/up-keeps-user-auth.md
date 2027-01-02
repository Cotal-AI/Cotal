---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

`cotal up` in the folder of a stopped stack starts it with user auth again when it last ran with user auth. Before, `cotal down` named `cotal up` as the next step and that start was refused without `--user-auth`. A start with `--open` is still refused there, and so is a plain start when the folder no longer holds its broker file or its pinned identity provider.
