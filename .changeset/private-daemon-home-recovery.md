---
"cotal-ai": patch
---

On Linux, `cotal daemon` commands and the desktop app refuse to use a default daemon folder that is a symbolic link. A broken link there does not count as a missing folder.
