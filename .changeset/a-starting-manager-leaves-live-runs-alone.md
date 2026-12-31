---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

A Manager that starts no longer takes over workflow runs that another live Manager drives. In a space with a static
key and several Managers, every start or restart of one Manager took all running workflows of the others: the step
that was running ended as cancelled, and the run could stay open without going on. The starting Manager now leaves
those runs alone. A run whose Manager is gone is still taken over, one minute after the start.
