---
"@cotal-ai/cli": patch
---

Fix fresh systemd user-service installation by finding the private seed stamp and writing literal paths. New units preserve trailing working-directory whitespace or backslashes with `/.` and keep dollar signs literal rather than letting systemd expand them in `ExecStart=` arguments. Existing units keep their original bytes until reinstalled.
