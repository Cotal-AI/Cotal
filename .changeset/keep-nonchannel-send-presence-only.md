---
"@cotal-ai/cli": patch
---

Keep direct and role sends independent of the channel registry. They still read authorized presence and use broker publish acknowledgements. Channel sends continue to read channel policy.
