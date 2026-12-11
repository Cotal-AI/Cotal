---
"@cotal-ai/manager": patch
---

Stopping an agent now also stops the agents it started, and theirs. Before, `cotal stop`, `cotal stop --self` and `cotal_despawn` freed the agent's seat before its process exited, so the manager's exit watcher found no seat and skipped the reap, and the agent's helpers kept running and kept their seats until each was stopped by hand. The stop now reaps them itself, the same way an agent's own exit or the end of a once task does: each helper is stopped hard and keeps its seat until its exit is proven, and its `seat reaped:` line names the agent that left.
