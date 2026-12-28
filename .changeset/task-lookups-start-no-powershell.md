---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, Stop, Start and Restart of the background service are faster, and so is starting the agent host of a space. Each of them checks Cotal's scheduled tasks several times, and every check used to start PowerShell.
