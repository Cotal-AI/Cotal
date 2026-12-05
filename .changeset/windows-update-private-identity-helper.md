---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

A refused and rolled-back Windows update with no background service installed no longer leaves a temporary package folder in the npm prefix. The update's npm worker mapped the installed `creation.node` while npm replaced the package, so Windows refused to delete npm's retired copy. The worker now maps a private copy instead, made in the update's own scratch folder after the installed file matches the build receipt beside it, and the update stops with a plain message if that check or the private folder fails. An update from an earlier release still runs its old worker for its first npm step.
