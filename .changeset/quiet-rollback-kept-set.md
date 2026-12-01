---
"@cotal-ai/workspace": patch
---

A successful `cotal update` no longer prints "Connector set … kept: an update can still roll back to it. Run `cotal ext seed` again to retry cleanup." The update keeps that set on purpose while it can still roll back, so there is nothing for the user to do.
