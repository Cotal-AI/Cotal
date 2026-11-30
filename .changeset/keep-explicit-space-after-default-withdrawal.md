---
"@cotal-ai/cli": patch
---

Keep commands pointed at a different registered space when a catalog refresh removes the saved default. The CLI clears the old selection and still refuses commands that relied on it.
