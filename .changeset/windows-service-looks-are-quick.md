---
"cotal-ai": patch
---

Checking the background service on Windows is quicker. Every look at its scheduled task read all tasks on the computer through a PowerShell module that can take several seconds to load the first time, and one request looked up to three times. Cotal now asks Windows for its own task only, and looks once where one answer is enough. The desktop app's list of agent apps and its Start, Stop and Restart answer sooner.
