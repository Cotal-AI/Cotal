---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent works on a workflow turn that it gets right after another one. When Jcode started a turn of its own in between, for example its reminder of open todos, the new workflow turn could be reported as done before Jcode had begun with it. It now waits until Jcode's own turn has ended.
