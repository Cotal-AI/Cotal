---
"cotal-ai": patch
---

The background service now reports an unknown sign-in state when it cannot check an agent app's account. A failed status command alone no longer means signed out. The Claude Code check excludes the provider variables listed by its connector.
