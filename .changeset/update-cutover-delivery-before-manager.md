---
"@cotal-ai/cli": patch
---

When `cotal update` moves a running local Manager to the installed release, it now starts the
delivery daemon again before it starts the replacement Manager. The replacement's registration
checks the superseded credentials through that daemon, so starting the Manager first left it
waiting for a daemon the update had stopped.
