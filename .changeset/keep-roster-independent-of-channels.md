---
"@cotal-ai/cli": patch
---

Let `cotal who` and `cotal endpoints` read authorized presence without channel registry access. Denied presence reads still refuse, and `who` still reports incomplete Manager reads.
