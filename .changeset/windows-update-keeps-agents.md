---
"cotal-ai": minor
---

On Windows, the setup program now updates Cotal while agents are running and keeps them running, instead of refusing. If the installed background service can't hand its agents over, as on the first update from a release without this change, setup changes nothing and asks you to stop your agents and choose Retry.
