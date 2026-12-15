---
"cotal-ai": patch
---

In the desktop app, a sign-in that succeeds before the background service has picked up that app's install reads as signed in with the pickup pending, not as ready. A pending pickup belongs to the app it was recorded for, by name and package: a list that shows that app gone, missing or under another package ends it, and so does an install that replaces it or hands the service to another copy.
