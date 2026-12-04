---
"@cotal-ai/cli": patch
---

On Windows, an update on a busy computer no longer refuses with "Windows process inspection could not list the process table". Before it updates, Cotal lists the running processes through Windows PowerShell to find Managers it must keep, and it gave that listing 15 seconds. PowerShell can take longer than that to start when the computer is busy. The limit is now 60 seconds.
