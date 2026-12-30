---
"cotal-ai": patch
---

On Windows, when your account sets `COTAL_HOME`, `cotal daemon install` and `cotal daemon setup` from the Cotal app no longer report a background service that never starts. The app's service always uses `%LOCALAPPDATA%\Cotal`, so the command now refuses before it changes anything and prints the step that fits. The app's own window was not affected.
