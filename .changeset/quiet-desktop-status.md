---
"cotal-ai": patch
---

On Windows, Cotal took much longer to open than it should, and an update that installs after you close the window could fail because the app's read of the background service took too long. The app no longer checks which Cotal installation runs the service on every read. It checks once when it opens, after an install or a Repair, and when you choose Refresh status, and it still offers Repair when another installation runs the service. That offer no longer appears by itself while the window stays open.
