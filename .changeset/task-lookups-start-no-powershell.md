---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

Stop, Start and Restart of the background service on Windows are faster. Each of them checks Cotal's scheduled task several times, and every check used to start PowerShell and another small program.
