---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, an installed agent app is found even right after the computer starts or while it is busy. Cotal reads the account's PATH where Windows keeps it, instead of starting PowerShell and giving up after a second and a half. One PATH entry that is not a full path no longer hides every agent app.
