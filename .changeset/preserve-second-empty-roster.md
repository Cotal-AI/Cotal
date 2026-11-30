---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Report `TARGET_UNAVAILABLE` when the last Manager registration disappears between the two roster registry reads. Preserve the native cause and make clear that no roster request was sent.