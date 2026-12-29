---
"@cotal-ai/delivery": patch
---

A file upload is no longer lost when the broker does not answer at the start of its commit. The file service now refuses that commit as not executed and keeps the upload, so the same commit can be sent again. Before, the upload was gone and the answer left open whether it had been stored.
