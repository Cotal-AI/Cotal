---
"cotal-ai": patch
---

Linux daemon workers and hosted Managers can start on older systemd releases that reject environment variable names without values. Their environment is passed through private files without putting values on the command line.
