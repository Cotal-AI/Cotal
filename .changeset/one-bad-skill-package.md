---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

One skill package that can't be used no longer blocks the others. Before, `cotal library` and every agent with a skill list were refused because of it. `cotal library` now names that package with its problems, and only an agent that asks for it is refused, with the reason. A Manager that lists its packages for their owner leaves it out and names it in its log.
