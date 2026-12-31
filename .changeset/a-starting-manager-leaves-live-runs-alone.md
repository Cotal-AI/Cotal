---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A Manager that starts no longer takes over workflow runs that another live Manager drives. In a space with a static
key and several Managers, every start or restart of one Manager took all running workflows of the others. The starting
Manager now leaves those runs alone. A run that no live Manager drives is still taken over, one minute after the
start.

A workflow step no longer stays open for ever when an earlier attempt of the run had withdrawn its turn. The step now
fails, so the program can catch it and go on. Before, a race with such a turn waited for its other branch.
