---
"@cotal-ai/core": patch
---

When two Cotal programs needed the same new folder under `.cotal` at the same moment, one of them could fail with "EEXIST: file already exists, mkdir". Both now use the folder.
