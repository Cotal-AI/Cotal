---
"cotal-ai": patch
---

On Linux, `cotal daemon install --dry-run` now accounts for the permissions that a real install would set on the default daemon folder when the background service is already installed. The preview leaves the folder's permissions unchanged.
