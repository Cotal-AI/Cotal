---
"@cotal-ai/cli": patch
---

`cotal update --self` no longer waits forever for an npm download of its release check that never finishes: it stops that download after 60 seconds for a package's metadata or 10 minutes for archives, changes nothing, and asks you to run the update again.
