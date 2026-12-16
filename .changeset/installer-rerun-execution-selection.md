---
"cotal-ai": patch
---

Restoring an interrupted update after the installer replaced the installed package now refreshes the restored descriptor for the new manifest, so the updater no longer locks out with "its recorded launch route changed". A timestamp-only touch of `package.json` also keeps a healthy retained selection on macOS.
