---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
---

`cotal_artifact_fetch` saves an attachment whose long name is in a script such as Chinese or Japanese. Before, it downloaded the file and then failed with `ENAMETOOLONG`.
