---
"cotal-ai": patch
---

Make the workflow concurrency check understand a release-conditional `queue:` value, so it passes again and records that docs deploys on main keep only the newest waiting run.
