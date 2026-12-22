---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On Linux app packages, `cotal update --check` now says it couldn’t check for updates when the check result is unknown. The exit code stays 3.
