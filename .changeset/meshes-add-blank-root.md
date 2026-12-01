---
"@cotal-ai/cli": patch
---

Reject an explicitly blank `--root` in `meshes add` before registering a space, as `space add` already does.
