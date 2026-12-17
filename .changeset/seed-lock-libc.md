---
"@cotal-ai/cli": patch
---

On Linux, repeated updates no longer reinstall every built-in connector when npm 10 omits the C library requirement for a platform-specific dependency from its lockfile.
