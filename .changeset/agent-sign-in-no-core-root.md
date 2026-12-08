---
"@cotal-ai/workspace": patch
---

Each agent sign-in no longer loads the whole core package. `cotal agent-bearer` reaches the Windows identity helper's private copy through the `@cotal-ai/core/secret-fs` subpath instead of the package root, so a seat's bearer refresh starts as fast as it was meant to.
