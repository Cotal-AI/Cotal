---
"cotal-ai": patch
---

On Windows, when the uninstaller stops because a step could not finish, it now writes which step stopped and why to `%LOCALAPPDATA%\CotalSetup\uninstall-message.txt`, so a silent uninstall's failure can be explained. A later uninstall that gets past those steps removes the file.
